// Public TikTok metadata collector. No video downloads, Google cookies, AI calls or public roster files.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile),ENDPOINT='https://qruxqlsbhyhwiqjdkyyc.supabase.co/functions/v1/pg-channel-tracking-test';
const day=ms=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ms));
const integer=n=>Number.isSafeInteger(n)&&n>=0?n:null;
async function identity(){
  const url=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL||'');url.searchParams.set('audience','centraltraining-pg-tiktok-test');
  const response=await fetch(url,{headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN},signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw Error('WORKER_IDENTITY_UNAVAILABLE');const value=await response.json();if(typeof value.value!=='string')throw Error('WORKER_IDENTITY_INVALID');
  console.log('::add-mask::'+value.value);return value.value;
}
async function call(action,data={}){
  const response=await fetch(ENDPOINT,{method:'POST',headers:{'Content-Type':'application/json','x-pg-worker':'1',Authorization:'Bearer '+await identity()},body:JSON.stringify({action,...data}),signal:AbortSignal.timeout(100000)});
  const result=await response.json().catch(()=>({}));if(!response.ok||!result.ok)throw Error('WORKER_API_'+response.status);return result;
}
function errorCode(error){
  const text=String(error?.stderr||error?.message||'');
  if(/private/i.test(text))return 'private';if(/not found|does not exist|not available|not exist/i.test(text))return 'not_found';if(/timed? ?out|timeout|ETIMEDOUT/i.test(text))return 'timeout';if(/blocked|captcha|403|429|Unable to extract secondary user ID|SSL/i.test(text))return 'blocked';return 'extractor_error';
}
async function ytdlp(url,limit,handle,secUid){
  const {stdout}=await exec('python',[fileURLToPath(new URL('./read_public.py',import.meta.url)),url,handle,String(limit),secUid||''],{timeout:45000,maxBuffer:12000000});
  const value=JSON.parse(stdout);if(!value||!Array.isArray(value.entries))throw Error('INVALID_PROFILE_RESULT');return value;
}
async function scan(account,job){
  let profile,lastError;
  const urls=account.secUid?['tiktokuser:'+account.secUid,'https://www.tiktok.com/@'+account.handle]:['https://www.tiktok.com/@'+account.handle];
  for(const url of urls){try{profile=await ytdlp(url,job.limitVideos,account.handle,account.secUid);break;}catch(error){lastError=error;if(/does not have any videos/i.test(String(error.stderr||error.message)))return {handle:account.handle,status:'ok',from:job.from,to:job.to,postsComplete:true,videos:[]};}}
  if(!profile?.followerProfile&&account.knownVideos?.[0]){
    try{const item=await ytdlp('https://www.tiktok.com/@'+account.handle+'/video/'+account.knownVideos[0],1,account.handle,account.secUid);if(item.followerProfile){if(!profile)profile={entries:[],posts_unknown:true};profile.followerProfile=item.followerProfile;}}catch{}
  }
  if(job.followersOnly)return profile?.followerProfile?{handle:account.handle,status:'ok',from:job.from,to:job.to,postsComplete:false,videos:[],followerProfile:profile.followerProfile}:{handle:account.handle,status:'failed',errorCode:errorCode(lastError)};
  if(!profile)return {handle:account.handle,status:'failed',errorCode:errorCode(lastError)};
  if(profile.posts_unknown)return {handle:account.handle,status:'failed',errorCode:'extractor_error',followerProfile:profile.followerProfile};
  const entries=profile.entries,seen=new Set(),videos=[];let missingDates=false;
  for(const entry of entries){
    const id=String(entry?.id||'');if(!/^\d{10,30}$/.test(id)||!Number.isFinite(entry.timestamp)){missingDates=true;continue;}
    const posted=day(entry.timestamp*1000);if(posted<job.from||posted>job.to||seen.has(id))continue;seen.add(id);
    const text=[entry.title,entry.description].filter(v=>typeof v==='string').join(' '),tags=[...text.matchAll(/#([\p{L}\p{N}_]{1,80})/gu)].map(m=>m[1].normalize('NFC').toLowerCase());
    // yt-dlp's TikTok extractor maps repost_count to TikTok stats.shareCount/share_count.
    const parts=[...new Set([entry.title,entry.description].filter(value=>typeof value==='string'))];
    const caption=parts.length?Array.from(parts.join('\n')).slice(0,5000).join(''):undefined;
    videos.push({id,day:posted,caption,postedAt:new Date(entry.timestamp*1000).toISOString(),durationSeconds:typeof entry.duration==='number'&&Number.isFinite(entry.duration)&&entry.duration>0?entry.duration:null,views:integer(entry.view_count),likes:integer(entry.like_count),comments:integer(entry.comment_count),shares:integer(entry.repost_count),hashtags:[...new Set(tags)].slice(0,100)});
  }
  const secUid=[profile.channel_id,...entries.slice(0,3).map(v=>v.channel_id),account.secUid].find(v=>typeof v==='string'&&/^MS4[a-zA-Z0-9_-]{10,197}$/.test(v))||null;
  return {handle:account.handle,status:'ok',followerProfile:profile.followerProfile,from:job.from,to:job.to,postsComplete:entries.length<job.limitVideos&&!missingDates,secUid,videos};
}
let job;
try{
  job=await call('worker_open');if(job.skip){console.log('No pending scan.');process.exit(0);}
  console.log('Collector started; channels: '+job.handles.length+'.');
  let cursor=0,success=0,failed=0,processed=0,stop=false;
  const started=Date.now(),pending=[];let flush=Promise.resolve();
  function submit(result){
    pending.push(result);if(pending.length<2)return;
    const batch=pending.splice(0);flush=flush.then(()=>call('worker_results',{jobId:job.jobId,results:batch}));
  }
  await Promise.all(Array.from({length:2},async()=>{
    while(cursor<job.handles.length&&!stop){
      if(Date.now()-started>39*60000){stop=true;break;}
      const account=job.handles[cursor++],result=await scan(account,job);
      processed++;if(result.status==='ok')success++;else failed++;submit(result);await flush;
      if(processed>=6&&success===0)stop=true;
      if(!stop)await new Promise(resolve=>setTimeout(resolve,900));
    }
  }));
  if(pending.length){const batch=pending.splice(0);flush=flush.then(()=>call('worker_results',{jobId:job.jobId,results:batch}));}await flush;
  const result=await call('worker_finish',{jobId:job.jobId,stoppedEarly:processed<job.handles.length});
  console.log('Collector finished: '+result.success+' success, '+result.failed+' failed; '+result.processed+'/'+result.total+' processed.');
  if(result.status==='failed')process.exitCode=1;
}catch{
  // Never print account handles, source responses, OIDC tokens or roster identities in public Actions logs.
  console.error('Collector could not complete. Saved observations are retained; check the Dashboard scan status.');process.exitCode=1;
}
