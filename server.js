const express=require('express'),cors=require('cors'),crypto=require('crypto'),admin=require('firebase-admin');
const {rateLimit}=require('express-rate-limit');
admin.initializeApp({credential:admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT))});
const db=admin.firestore(),FV=admin.firestore.FieldValue;
const C={FEE:0.2,BETA_CUT:0.1,MIN_PAYOUT:500,AUTHOR_SHARE:0.7,PACKS:{2:300,4.5:500,6:1000}};
const r1=x=>Math.round(x*10)/10,W=u=>db.doc('wallets/'+u);
const fail=(s,m)=>Object.assign(new Error(m),{status:s});
const num=(v,min)=>{v=Number(v);if(!isFinite(v)||v<min||Math.abs(v*10-Math.round(v*10))>1e-6)throw fail(400,'Invalid amount');return r1(v)};
const bal=async(t,u)=>{const s=await t.get(W(u));if(!s.exists)throw fail(404,'Wallet not found');return s.data().codo||0};
const fees=(t,o)=>t.set(db.doc('platform/fees'),Object.fromEntries(Object.entries(o).map(([k,v])=>[k,FV.increment(v)])),{merge:true});
const hp=(p,s)=>crypto.scryptSync(p,s,32).toString('hex');

const app=express();app.set('trust proxy',1);
app.use(cors({origin:(process.env.ALLOWED_ORIGIN||'*').split(',').map(s=>s.trim()),allowedHeaders:['Authorization','Content-Type']}));
app.use(express.json({limit:'20kb'}));
app.use(rateLimit({windowMs:60000,limit:60}));
app.get('/',(q,s)=>s.json({ok:true}));
app.use(async(q,s,n)=>{
  try{const m=/^Bearer (.+)$/.exec(q.headers.authorization||'');if(!m)throw 0;q.uid=(await admin.auth().verifyIdToken(m[1])).uid;n()}
  catch(e){s.status(401).json({error:'Sign in again'})}
});
const R=(m,p,fn)=>app[m](p,(q,s)=>fn(q).then(r=>s.json(r||{ok:true})).catch(e=>{if(!e.status)console.error(e);s.status(e.status||500).json({error:e.status?e.message:'Server error'})}));

async function checkPin(u,p){
  const r=db.doc('pins/'+u),s=await r.get();
  if(!s.exists)throw fail(400,'Set a PIN first');
  const d=s.data();
  if(d.lockUntil&&d.lockUntil>Date.now())throw fail(429,'Too many attempts. Try again in 15 minutes.');
  if(hp(String(p),d.salt)!==d.h){const f=(d.fails||0)+1;await r.update(f>=5?{fails:0,lockUntil:Date.now()+900000}:{fails:f});throw fail(403,'Wrong PIN')}
  if(d.fails)await r.update({fails:0});
}

R('post','/topup/verify',async q=>{
  const u=q.uid,ref=String(q.body.txRef||'');
  if(!ref.startsWith('DF-'+u.slice(0,6)+'-'))throw fail(403,'Bad reference');
  const res=await fetch('https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref='+encodeURIComponent(ref),{headers:{Authorization:'Bearer '+process.env.FLW_SECRET}});
  const x=(await res.json()).data;
  if(!x||x.status!=='successful'||x.currency!=='USD'||x.tx_ref!==ref)throw fail(400,'Payment not confirmed yet');
  const codo=C.PACKS[x.amount];if(!codo)throw fail(400,'Unknown pack');
  await db.runTransaction(async t=>{
    const tr=db.doc('topups/'+ref);if((await t.get(tr)).exists)throw fail(409,'Already credited');
    await bal(t,u);
    t.set(tr,{uid:u,codo,usd:x.amount,flwId:x.id,at:FV.serverTimestamp()});
    t.update(W(u),{codo:FV.increment(codo)});
  });
  return {codo};
});

R('get','/pin/status',async q=>({set:(await db.doc('pins/'+q.uid).get()).exists}));
R('post','/pin/set',async q=>{
  const p=String(q.body.pin||'');if(!/^\d{4,6}$/.test(p))throw fail(400,'PIN must be 4 to 6 digits');
  const r=db.doc('pins/'+q.uid);if((await r.get()).exists)throw fail(409,'PIN already set');
  const salt=crypto.randomBytes(16).toString('hex');await r.set({salt,h:hp(p,salt),fails:0});
});

R('post','/send',async q=>{
  const u=q.uid,amt=num(q.body.amount,0.1),serial=String(q.body.serial||'').toUpperCase();
  await checkPin(u,q.body.pin);
  const a=await db.doc('accounts/'+serial).get();if(!a.exists)throw fail(404,'Account not found');
  const to=a.data().uid;if(to===u)throw fail(400,'You cannot send to yourself');
  const [uf,ut]=await Promise.all([db.doc('users/'+u).get(),db.doc('users/'+to).get()]);
  if(!ut.exists||'CODO-'+String(ut.data().serialNo).padStart(6,'0')!==serial)throw fail(400,'Account is not verified');
  const total=r1(amt+C.FEE);
  await db.runTransaction(async t=>{
    const b=await bal(t,u);await bal(t,to);
    if(b<total)throw fail(400,'Not enough CODO');
    t.update(W(u),{codo:FV.increment(-total)});t.update(W(to),{codo:FV.increment(amt)});
    t.set(db.collection('transfers').doc(),{from:u,to,fromSerial:'CODO-'+String(uf.data().serialNo).padStart(6,'0'),toSerial:serial,fromName:uf.data().name||'',toName:ut.data().name||'',amount:amt,fee:C.FEE,at:FV.serverTimestamp()});
    fees(t,{transfers:C.FEE});
  });
});

R('post','/unlock',async q=>{
  const u=q.uid,{bookId,chapterId}=q.body;
  const [b,c]=await Promise.all([db.doc('books/'+bookId).get(),db.doc(`books/${bookId}/chapters/${chapterId}`).get()]);
  if(!b.exists||!c.exists)throw fail(404,'Chapter not found');
  const price=c.data().price||0,au=b.data().authorId;
  if(price<=0||au===u)return {free:true};
  const pr=db.doc('purchases/'+u+'_'+chapterId);
  await db.runTransaction(async t=>{
    if((await t.get(pr)).exists)return;
    const bb=await bal(t,u);await bal(t,au);
    if(bb<price)throw fail(400,'Not enough CODO');
    const share=r1(price*C.AUTHOR_SHARE);
    t.update(W(u),{codo:FV.increment(-price)});t.update(W(au),{codo:FV.increment(share)});
    t.set(pr,{buyer:u,author:au,bookId,chapterId,price,authorShare:share,at:FV.serverTimestamp()});
    fees(t,{chapters:r1(price-share)});
  });
});

R('post','/payout',async q=>{
  const u=q.uid,amt=num(q.body.amount,C.MIN_PAYOUT);if(!Number.isInteger(amt))throw fail(400,'Use a whole number');
  const [pm,us]=await Promise.all([db.doc('payoutMethods/'+u).get(),db.doc('users/'+u).get()]);
  if(!pm.exists)throw fail(400,'Add a payout method first');const p=pm.data();
  await db.runTransaction(async t=>{
    if(await bal(t,u)<amt)throw fail(400,'Not enough CODO');
    t.update(W(u),{codo:FV.increment(-amt)});
    t.set(db.collection('payouts').doc(),{uid:u,name:(us.data()||{}).name||'',amount:amt,status:'pending',bank:p.bank,accountNumber:p.number,accountName:p.name,at:FV.serverTimestamp()});
  });
});

R('post','/beta/hire',async q=>{
  const u=q.uid,{betaId,bookId}=q.body;
  const [p,b,us]=await Promise.all([db.doc('betaProfiles/'+betaId).get(),db.doc('books/'+bookId).get(),db.doc('users/'+u).get()]);
  if(!p.exists||p.data().status!=='verified'||betaId===u)throw fail(400,'Beta reader unavailable');
  if(!b.exists||b.data().authorId!==u)throw fail(403,'Not your book');
  const rate=p.data().rate;
  await db.runTransaction(async t=>{
    if(await bal(t,u)<rate)throw fail(400,'Not enough CODO');
    t.update(W(u),{codo:FV.increment(-rate)});
    t.set(db.collection('betaJobs').doc(),{author:u,authorName:(us.data()||{}).name||'Author',beta:betaId,betaName:p.data().name,bookId,bookTitle:b.data().title,rate,status:'open',at:FV.serverTimestamp()});
  });
});
const job=(want,fn)=>async q=>{
  const jr=db.doc('betaJobs/'+q.body.jobId);
  await db.runTransaction(async t=>{
    const s=await t.get(jr);if(!s.exists||s.data().author!==q.uid||s.data().status!==want)throw fail(400,'Job not available');
    await bal(t,s.data().beta);await bal(t,q.uid);fn(t,jr,s.data(),q.uid);
  });
};
R('post','/beta/release',job('submitted',(t,jr,j)=>{
  const share=r1(j.rate*(1-C.BETA_CUT));
  t.update(jr,{status:'released'});t.update(W(j.beta),{codo:FV.increment(share)});fees(t,{beta:r1(j.rate-share)});
}));
R('post','/beta/cancel',job('open',(t,jr,j,u)=>{t.update(jr,{status:'cancelled'});t.update(W(u),{codo:FV.increment(j.rate)})}));

app.listen(process.env.PORT||3000);