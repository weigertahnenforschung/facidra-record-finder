const path=require('node:path');
const crypto=require('node:crypto');
const {query,makeJob,run}=require('./search');
const {loadCatalog,DATA}=require('./catalog');
const {CONTEXT_MODEL,DETAIL_MODEL}=require('./vision');
const jobs=new Map();
const publicJob=({files,controller,...job})=>job;
function localMutation(req,res,next){
  // The finder is intended for a single local operator. Block cross-origin API calls
  // even though the legacy server installs permissive CORS.
  const origin=req.get('origin');
  if(origin){
    try{if(new URL(origin).host!==req.get('host'))return res.status(403).json({error:'Cross-Origin-Aufruf blockiert.'});}
    catch{return res.status(403).json({error:'Ungültiger Origin.'});}
  }
  next();
}
module.exports=function registerFinder(app){
  const html=path.join(__dirname,'..','public','finder.html');
  app.get('/',(req,res)=>res.sendFile(html));
  app.get('/finder',(req,res)=>res.sendFile(html));
  app.get('/api/finder/catalog',async(req,res)=>{
    try{
      const parishes=await loadCatalog();
      res.json({parishes:parishes.length,books:parishes.reduce((n,p)=>n+p.books.length,0),pages:parishes.reduce((n,p)=>n+p.books.reduce((t,b)=>t+b.pages.length,0),0),keyConfigured:!!process.env.GEMINI_API_KEY,models:{context:CONTEXT_MODEL,detail:DETAIL_MODEL},dataDir:DATA});
    }catch(err){res.status(500).json({error:err.message});}
  });
  app.post('/api/finder/jobs',localMutation,(req,res)=>{
    if([...jobs.values()].some(j=>j.status==='running'))return res.status(409).json({error:'Eine Suche läuft bereits.'});
    try{
      const q=query(req.body||{});
      const key=(process.env.GEMINI_API_KEY||'').trim();
      if(!key)return res.status(400).json({error:'GEMINI_API_KEY in .env ergänzen und Server neu starten.'});
      const id=crypto.randomUUID(),job=makeJob(id,q);
      while(jobs.size>=20){const oldest=[...jobs.keys()][0];jobs.delete(oldest);}
      jobs.set(id,job);
      res.status(202).json({id,status:job.status});
      run(job,key).catch(e=>{job.status='error';job.progress=e.message;});
    }catch(err){res.status(400).json({error:err.message});}
  });
  app.get('/api/finder/jobs/:id',(req,res)=>{
    const job=jobs.get(req.params.id);if(!job)return res.status(404).json({error:'Suche nicht gefunden.'});
    res.set('Cache-Control','no-store').json(publicJob(job));
  });
  app.post('/api/finder/jobs/:id/cancel',localMutation,(req,res)=>{
    const job=jobs.get(req.params.id);if(!job)return res.status(404).json({error:'Suche nicht gefunden.'});
    if(job.status==='running'){job.controller.abort();job.progress='Suche wird abgebrochen …';}
    res.json({status:job.status});
  });
  app.get('/api/finder/jobs/:id/images/:image',(req,res)=>{
    const file=jobs.get(req.params.id)?.files.get(req.params.image);
    if(!file)return res.sendStatus(404);
    res.set('Cache-Control','private, no-store');res.sendFile(file);
  });
};
