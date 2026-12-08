import{randomBytes,randomUUID}from'node:crypto';import type{Server}from'socket.io';import type{GameConnection}from'./connection.js';import{DEFAULT_MAX_ROUNDS,DEFAULT_TIMER,MAX_PLAYERS,MIN_PLAYERS,WITHDRAW_COOLDOWN_MS,MSG_SEC_CHECK_SCENE,createSensitiveWordChecker,mergeGroups,normalizeNickname,normalizeWord,sanitizeSettings,type ColorId,type Ack,type ClientToServerEvents,type ContentCheckResult,type FeedItem,type Group,type GroupProposal,type MsgSecCheckScene,type Player,type ProposalDecision,type RoomState,type ServerToClientEvents,type SessionPayload,type Settings,type Submission}from'@word-sync/shared';import{WechatContentSecurity}from'./wechat.js';
// 服务端敏感词校验：
// - 微信端（云托管请求头带 x-wx-openid）调用官方 gameMsgSecCheck 云调用；
// - web 端（无 openid）回退本地词库（fwwdn/sensitive-stop-words + 补充词）；
// - 云调用失败时同样回退本地词库，避免阻断游戏。
// SENSITIVE_WORDS 环境变量可注入额外词库（逗号或竖线分隔）。
const extraSensitive=(process.env.SENSITIVE_WORDS??'').split(/[,|]/).map(v=>v.trim()).filter(Boolean);
const localSensitive=createSensitiveWordChecker({extraWords:extraSensitive});
// 惰性创建：确保 .env 已加载后再读取配置。
let wechatSecurity:WechatContentSecurity|undefined;
export function contentSecurity(){return wechatSecurity??=new WechatContentSecurity({appid:process.env.WECHAT_APPID,fromAppid:process.env.WECHAT_FROM_APPID,apiBase:process.env.WECHAT_API_BASE})}
/** 只读内容安全检测：不产生业务副作用，供输入过程中实时校验。 */
async function inspectContent(value:string,openid?:string,scene:MsgSecCheckScene=MSG_SEC_CHECK_SCENE.chat):Promise<{hit:boolean;message:string}>{
  const client=contentSecurity();
  if(openid){
    try{const r=await client.msgSecCheck({openid,content:value,scene});return{hit:r.hit,message:r.message}}
    catch(e){client.note(`云调用失败，回退本地词库：${(e as Error).message}`)}
  }else{client.note('无 openid（web 端或非云托管调用），使用本地词库')}
  const r=localSensitive.check(value);return{hit:r.hit,message:r.message}
}
async function sensitiveReject(a:A<null>,value:string,openid?:string,scene:MsgSecCheckScene=MSG_SEC_CHECK_SCENE.chat):Promise<boolean>{
  const r=await inspectContent(value,openid,scene);if(r.hit){fail(a,r.message);return true}return false
}
type IO=Server<ClientToServerEvents,ServerToClientEvents>;type S=GameConnection;type A<T>=Ack<T>|undefined;interface IP extends Player{reconnectToken:string;socketId?:string}interface Room{roundPlayers?:Player[];gameId:string;result?:RoomState;code:string;ownerId:string;phase:RoomState['phase'];players:Map<string,IP>;settings:Settings;round:number;roundId:string;roundStartedAt:number;proposalVersion:number;deadline:number|null;nextRoundAt:number|null;submissions:Submission[];withdrawn:Map<string,{submission:Submission;withdrawnAt:number}>;groups:Group[];proposals:GroupProposal[];proposalHistory:ProposalDecision[];feed:FeedItem[];history:RoomState['history'];timer?:NodeJS.Timeout;endReason?:RoomState['endReason'];winnerWord?:string}const ok=<T>(a:A<T>,data:T)=>a?.({ok:true,data}),fail=<T>(a:A<T>,error:string)=>a?.({ok:false,error});
const WITHDRAW_FALLBACK_MS = 3000;
const OFFLINE_TIMEOUT_MS=5*60*1000;
export class GameService{private offlineTimers=new Map<string,NodeJS.Timeout>();readonly rooms=new Map<string,Room>();private sessions=new Map<string,{roomCode:string;playerId:string}>();private connections=new Map<string,S>();constructor(_io?:IO){}bind(s:S){this.connections.set(s.id,s);s.on('time:sync',(_p,a)=>{const receivedAt=Date.now();ok(a,{receivedAt,sentAt:Date.now()});});s.on('content:check',(p,a)=>this.checkContent(s,p,a));s.on('room:create',(p,a)=>this.create(s,p.nickname,a));s.on('room:join',(p,a)=>this.join(s,p.code,p.nickname,a));s.on('room:reconnect',(p,a)=>this.reconnect(s,p,a));s.on('room:leave',a=>this.leave(s,a));s.on('room:kick',(p,a)=>this.kick(s,p,a));s.on('lobby:rename',(n,a)=>this.rename(s,n,a));s.on('lobby:ready',(r,a)=>this.ready(s,r,a));s.on('lobby:settings',(v,a)=>this.settings(s,v,a));s.on('game:withdraw',(p,a)=>this.withdraw(s,p,a));s.on('game:submit',(p,a)=>this.submit(s,p,a));s.on('group:propose',(p,a)=>this.propose(s,p,a));s.on('group:approve',(p,a)=>this.confirm(s,p,a));s.on('group:confirm',(p,a)=>this.confirm(s,p,a));s.on('group:reject',(p,a)=>this.reject(s,p,a));s.on('group:chat',(p,a)=>this.chat(s,p,a));s.on('game:rematch',(p,a)=>this.rematch(s,p,a));s.on('disconnect',()=>this.disconnect(s))}
private code(){let c;do c=randomBytes(3).toString('hex').toUpperCase();while(this.rooms.has(c));return c}private found(s:S){const x=this.sessions.get(s.id),r=x&&this.rooms.get(x.roomCode),p=r&&r.players.get(x!.playerId);return r&&p?{r,p}:undefined}private player(n:string|undefined,id:string):IP{return{colorId:0,returnedToLobby:false,id:randomUUID(),nickname:normalizeNickname(n),ready:false,connected:true,reconnectToken:randomBytes(24).toString('hex'),socketId:id}}private attach(s:S,r:Room,p:IP){this.sessions.set(s.id,{roomCode:r.code,playerId:p.id});s.join(r.code)}private payload(r:Room,p:IP):SessionPayload{return{roomCode:r.code,playerId:p.id,reconnectToken:p.reconnectToken}}private openid(s:S){return s.openid}
 private async checkContent(s:S,p:{text:string;scene?:number},a:A<ContentCheckResult>){const text=typeof p?.text==='string'?p.text.slice(0,2500):'';if(!text.trim())return ok(a,{hit:false,message:''});const scene=(p?.scene===1?1:MSG_SEC_CHECK_SCENE.chat) as MsgSecCheckScene;ok(a,await inspectContent(text,this.openid(s),scene))}
 private async create(s:S,n:string|undefined,a:A<SessionPayload>){
  if(this.found(s))return fail(a,'已经在房间。');
  if(n&&await sensitiveReject(a as A<null>,n,this.openid(s),MSG_SEC_CHECK_SCENE.profile))return;
  if(this.connections.get(s.id)!==s)return fail(a,'连接已断开。');
  if(this.found(s))return fail(a,'已经在房间。');
  const p=this.player(n,s.id),code=this.code();
  const r:Room={gameId:randomUUID(),code,ownerId:p.id,phase:'lobby',players:new Map([[p.id,p]]),settings:{timerSeconds:DEFAULT_TIMER,maxRounds:DEFAULT_MAX_ROUNDS},round:0,roundId:'',roundStartedAt:0,proposalVersion:0,deadline:null,nextRoundAt:null,submissions:[],withdrawn:new Map(),groups:[],proposals:[],proposalHistory:[],feed:[],history:[]};
  this.rooms.set(code,r);this.attach(s,r,p);ok(a,this.payload(r,p));this.broadcast(r);
 }
 private async join(s:S,c:string,n:string|undefined,a:A<SessionPayload>){
  if(this.found(s))return fail(a,'已经在房间。');
  if(n&&await sensitiveReject(a as A<null>,n,this.openid(s),MSG_SEC_CHECK_SCENE.profile))return;
  if(this.connections.get(s.id)!==s)return fail(a,'连接已断开。');
  if(this.found(s))return fail(a,'已经在房间。');
  const r=this.rooms.get(c.trim().toUpperCase());
  if(!r)return fail(a,'未找到房间。');
  if(r.phase!=='lobby'&&!(r.phase==='ended'&&[...r.players.values()].some(p=>p.returnedToLobby)))return fail(a,'游戏已经开始。');
  if(r.players.size>=MAX_PLAYERS)return fail(a,'房间已满。');
  const p=this.player(n,s.id);p.returnedToLobby=r.phase==='ended';
  p.colorId=[0,1,2,3,4,5].find(id=>![...r.players.values()].some(v=>v.colorId===id)) as ColorId;
  r.players.set(p.id,p);this.attach(s,r,p);ok(a,this.payload(r,p));this.broadcast(r);
 }
 private reconnect(s:S,x:SessionPayload,a:A<SessionPayload>){
  const r=this.rooms.get(x.roomCode.toUpperCase()),p=r?.players.get(x.playerId);
  if(!r||!p||p.reconnectToken!==x.reconnectToken)return fail(a,'会话已过期。');
  const current=this.found(s);
  if(current&&current.p!==p)return fail(a,'已经在房间。');
  if(p.socketId&&p.socketId!==s.id){
   const old=this.connections.get(p.socketId);
   this.sessions.delete(p.socketId);old?.leave(r.code);old?.disconnect(true);
  }
  this.clearOfflineTimer(p.id);p.connected=true;p.socketId=s.id;
  this.attach(s,r,p);ok(a,this.payload(r,p));this.broadcast(r);this.tryStart(r);
 }
 private async rename(s:S,n:string,a:A<null>){const f=this.found(s);if(!f||!this.inLobby(f.r,f.p))return fail(a,'只能在大厅修改昵称。');if(await sensitiveReject(a,n,this.openid(s),MSG_SEC_CHECK_SCENE.profile))return;f.p.nickname=normalizeNickname(n);ok(a,null);this.broadcast(f.r)}private ready(s:S,v:boolean,a:A<null>){const f=this.found(s);if(!f||!this.inLobby(f.r,f.p))return fail(a,'不在大厅。');f.p.ready=!!v;ok(a,null);this.broadcast(f.r);this.tryStart(f.r)}private settings(s:S,v:Partial<Settings>,a:A<null>){const f=this.found(s);if(!f||!this.inLobby(f.r,f.p))return fail(a,'只能在大厅设置。');if(f.r.ownerId!==f.p.id)return fail(a,'只有房主可以修改设置。');f.r.settings=sanitizeSettings(v,f.r.settings);ok(a,null);this.broadcast(f.r)}
private tryStart(r:Room){if((r.phase==='lobby'||r.phase==='ended')&&r.players.size>=MIN_PLAYERS&&[...r.players.values()].every(p=>p.ready&&p.connected&&this.inLobby(r,p)))this.start(r)}
 private inLobby(r:Room,p:IP){return r.phase==='lobby'||(r.phase==='ended'&&p.returnedToLobby)}
 private start(r:Room,expectedRoundId?:string){if(r.phase==='lobby'||r.phase==='ended'){r.gameId=randomUUID();r.result=undefined;Object.assign(r,{round:0,groups:[],history:[],endReason:undefined,winnerWord:undefined});for(const p of r.players.values()){p.returnedToLobby=false;p.ready=false}}if(expectedRoundId&&r.roundId!==expectedRoundId)return;clearTimeout(r.timer);r.round++;r.roundId=randomUUID();r.roundStartedAt=Date.now();r.roundPlayers=[...r.players.values()].map(({reconnectToken:_,socketId:__,...p})=>({...p}));r.proposalVersion=0;r.phase='writing';r.submissions=[];r.withdrawn.clear();r.proposals=[];r.proposalHistory=[];r.feed=[];r.deadline=r.roundStartedAt+r.settings.timerSeconds*1000;r.nextRoundAt=null;const roundId=r.roundId;r.timer=setTimeout(()=>this.timeout(r,roundId),r.settings.timerSeconds*1000);this.broadcast(r)}private fresh(r:Room,id:string,version?:number){return r.roundId===id&&(version===undefined||r.proposalVersion===version)}
private repeatedWord(r:Room,word:string):boolean{
 if(!r.settings.preventRepeatWords||!word)return false;
 const key=normalizeWord(word).toLocaleLowerCase('zh-CN');
 const matches=(value:string)=>normalizeWord(value).toLocaleLowerCase('zh-CN')===key;
 // 只检查已结束回合的最终提交；本轮仍可同词，未提交的候选不计入。
 return r.history.some(round=>
  round.submissions.some(submission=>matches(submission.word))
 );
}
private withdraw(s:S,x:{roundId:string},a:A<null>){
 const f=this.found(s),now=Date.now();
 if(!f||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId)||!f.r.deadline||now>=f.r.deadline)return fail(a,'本回合已结束，无法撤销。');
 if(f.r.groups.some(g=>g.members.includes(f.p.id)))return fail(a,'小组锁定的词语无法单人撤销。');
 const submission=f.r.submissions.find(v=>v.playerId===f.p.id);
 if(!submission)return fail(a,'尚未锁定词语。');
 if(now-submission.receivedAt<WITHDRAW_COOLDOWN_MS)return fail(a,'刚刚锁定，请稍后再撤销。');
 f.r.withdrawn.set(f.p.id,{submission,withdrawnAt:now});
 f.r.submissions=f.r.submissions.filter(v=>v.playerId!==f.p.id);
 f.r.feed=f.r.feed.filter(v=>v.playerId!==f.p.id||v.kind!=='submission');
 ok(a,null);this.broadcast(f.r);
}
private async submit(s:S,x:{word:string;roundId:string},a:A<null>){const f=this.found(s);if(!f||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId))return fail(a,'回合已过期。');if(f.r.groups.some(g=>g.members.includes(f.p.id)))return fail(a,'小组成员只能提议、同意或否决候选词。');if(typeof x.word!=='string')return fail(a,'无效词。');if(Array.from(x.word).length>12)return fail(a,'每轮词语最多 12 个字。');
 const word=normalizeWord(x.word);
 if(this.repeatedWord(f.r,word))return fail(a,'本局之前的回合已提交过这个词，请换一个。');
 if(await sensitiveReject(a,x.word,this.openid(s),MSG_SEC_CHECK_SCENE.chat))return;
 const now=Date.now();
 if(this.found(s)?.p!==f.p||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId)||!f.r.deadline||now>=f.r.deadline)return fail(a,'回合已过期。');
 if(f.r.submissions.some(v=>v.playerId===f.p.id))return fail(a,'已经提交。');f.r.withdrawn.delete(f.p.id);f.r.submissions.push({playerId:f.p.id,colorId:f.p.colorId,nickname:f.p.nickname,word,receivedAt:now,timedOut:false});this.submissionFeed(f.r,f.p,word);const invalid=f.r.proposals.filter(p=>p.memberIds.includes(f.p.id));for(const p of invalid)f.r.proposalHistory.push({proposal:structuredClone(p),status:'invalidated',decidedBy:f.p.id,decidedAt:Date.now()});f.r.proposals=f.r.proposals.filter(p=>!invalid.includes(p));if(invalid.length)f.r.proposalVersion++;ok(a,null);this.broadcast(f.r);if([...f.r.players.keys()].every(id=>f.r.submissions.some(s=>s.playerId===id)))this.reveal(f.r,'all-submitted')}private timeout(r:Room,roundId:string){
  if(r.phase!=='writing'||r.roundId!==roundId)return;
  this.reveal(r,'timeout');
 }
 private completeSubmissions(r:Room,settledAt:number,timedOut:boolean){
  for(const p of r.players.values()){
   if(r.submissions.some(s=>s.playerId===p.id))continue;
   const withdrawn=r.withdrawn.get(p.id);
   if(withdrawn&&settledAt-withdrawn.withdrawnAt<=WITHDRAW_FALLBACK_MS){
    r.submissions.push(withdrawn.submission);
    this.submissionFeed(r,p,withdrawn.submission.word);
   }else if(timedOut){
    const candidate=[...r.proposals].reverse().find(v=>v.memberIds.includes(p.id));
    r.submissions.push({playerId:p.id,colorId:p.colorId,nickname:p.nickname,word:candidate?.word??'',receivedAt:Date.now(),timedOut:!candidate});
    if(candidate&&!r.feed.some(i=>i.kind==='timeout'&&i.visibleMemberIds.includes(p.id)))this.event(r,p,'timeout',candidate.word,candidate.memberIds);
   }
  }
  r.withdrawn.clear();
 }
 private reveal(r:Room,reason:'all-submitted'|'timeout'|'player-left'){if(r.phase!=='writing')return;
  this.completeSubmissions(r,Math.min(Date.now(),r.deadline??Infinity),reason==='timeout');
  clearTimeout(r.timer);r.deadline=null;r.phase='reveal';const before=structuredClone(r.groups);const matches=new Map<string,Submission[]>();for(const v of r.submissions)if(v.word&&r.players.has(v.playerId)){const key=v.word.toLocaleLowerCase('zh-CN');matches.set(key,[...(matches.get(key)??[]),v])}const merges:GroupProposal[]=[...matches.values()].filter(v=>v.length>1).map(v=>({id:randomUUID(),roundId:r.roundId,version:r.proposalVersion,proposerId:v[0]!.playerId,memberIds:v.map(s=>s.playerId),word:v[0]!.word,confirmations:v.map(s=>s.playerId),createdAt:Date.now()}));r.groups=mergeGroups(r.groups,merges,[...r.players.values()],r.round);for(const g of r.groups){const prior=before.find(v=>v.id===g.id);if(!prior||prior.members.length!==g.members.length)this.event(r,r.players.get(g.members[0]!)!,'merge',`${g.memberNames.join('、')}达成同频`,[...r.players.keys()],g.members);}const winner=r.groups.find(g=>g.word.trim()&&r.players.size>=MIN_PLAYERS&&[...r.players.keys()].every(id=>g.members.includes(id)));if(r.players.size<MIN_PLAYERS){r.phase='ended';r.endReason='insufficient-players'}else if(winner){r.phase='ended';r.endReason='all-same';r.winnerWord=winner.word}else if(r.round>=r.settings.maxRounds){r.phase='ended';r.endReason='max-rounds'}r.history.push({round:r.round,roundId:r.roundId,submissions:structuredClone(r.submissions),groups:structuredClone(before),mergeBefore:before,mergeAfter:structuredClone(r.groups),entities:structuredClone(r.roundPlayers??[]),proposalSnapshots:structuredClone(r.proposals),result:{endReason:r.endReason,winnerWord:r.winnerWord},feed:structuredClone(r.feed),proposals:structuredClone(r.proposalHistory),startedAt:r.roundStartedAt,endedAt:Date.now(),revealReason:reason});if(r.phase==='ended'){r.nextRoundAt=null;r.result=structuredClone(this.state(r));}else{r.nextRoundAt=Date.now()+5000;const roundId=r.roundId;r.timer=setTimeout(()=>{if(r.phase==='reveal')this.start(r,roundId)},5000)}this.broadcast(r)}
 private proposalContext(s:S,x:{roundId:string;proposalVersion:number;proposalId:string},a:A<null>){const f=this.found(s);if(!f||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId,x.proposalVersion)){fail(a,'提案已过期。');return}const proposal=f.r.proposals.find(p=>p.id===x.proposalId);if(!proposal){fail(a,'提案已过期。');return}if(!proposal.memberIds.includes(f.p.id)){fail(a,'无权处理该提案。');return}{const{p:player,...room}=f;return{...room,player,proposal}}}
private async propose(s:S,x:{roundId:string;proposalVersion:number;word:string},a:A<null>){const f=this.found(s);if(!f||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId,x.proposalVersion))return fail(a,'提案已过期。');if(typeof x.word!=='string'||Array.from(x.word).length>12)return fail(a,'每轮词语最多 12 个字。');const g=f.r.groups.find(g=>g.members.includes(f.p.id));const word=typeof x.word==='string'?normalizeWord(x.word):'';if(!g||!word)return fail(a,'需要同频小组和非空候选词。');
 if(this.repeatedWord(f.r,word))return fail(a,'本局之前的回合已提交过这个词，请换一个候选。');
 if(await sensitiveReject(a,word,this.openid(s),MSG_SEC_CHECK_SCENE.chat))return;
 if(this.found(s)?.p!==f.p||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId,x.proposalVersion)
  ||!f.r.groups.includes(g))return fail(a,'提案已过期。');
 if(g.members.some(id=>f.r.submissions.some(v=>v.playerId===id)))return fail(a,'小组已有成员提交。');if(f.r.proposals.some(p=>p.memberIds.some(id=>g.members.includes(id))))return fail(a,'本组已有候选词，请先确认或否决。');f.r.proposals.push({id:randomUUID(),groupId:g.id,roundId:f.r.roundId,version:++f.r.proposalVersion,proposerId:f.p.id,memberIds:[...g.members],word,confirmations:[f.p.id],createdAt:Date.now()});this.event(f.r,f.p,'proposed',word,g.members);ok(a,null);this.broadcast(f.r)}
 private confirm(s:S,x:{roundId:string;proposalVersion:number;proposalId:string},a:A<null>){const c=this.proposalContext(s,x,a);if(!c)return;const{r,player,proposal}=c;if(proposal.confirmations.includes(player.id))return fail(a,'已经同意。');proposal.confirmations.push(player.id);this.event(r,player,'agreed',proposal.word,proposal.memberIds);if(proposal.memberIds.every(id=>proposal.confirmations.includes(id))){if(proposal.memberIds.some(id=>r.submissions.some(v=>v.playerId===id)))return fail(a,'小组已有成员提交。');r.proposalHistory.push({proposal:structuredClone(proposal),status:'approved',decidedBy:player.id,decidedAt:Date.now()});r.proposals=r.proposals.filter(v=>v.id!==proposal.id);for(const id of proposal.memberIds){const p=r.players.get(id)!;r.submissions.push({playerId:id,colorId:p.colorId,nickname:p.nickname,word:proposal.word,receivedAt:Date.now(),timedOut:false});}this.event(r,player,'approved',proposal.word,proposal.memberIds);r.proposalVersion++;}ok(a,null);if([...r.players.keys()].every(id=>r.submissions.some(s=>s.playerId===id)))this.reveal(r,'all-submitted');else this.broadcast(r)}
 private reject(s:S,x:{roundId:string;proposalVersion:number;proposalId:string},a:A<null>){const c=this.proposalContext(s,x,a);if(!c)return;c.r.proposals=c.r.proposals.filter(p=>p.id!==c.proposal.id);c.r.proposalHistory.push({proposal:structuredClone(c.proposal),status:'rejected',decidedBy:c.player.id,decidedAt:Date.now()});this.event(c.r,c.player,'refused',c.proposal.word,c.proposal.memberIds);this.event(c.r,c.player,'rejected',c.proposal.word,c.proposal.memberIds);c.r.proposalVersion++;ok(a,null);this.broadcast(c.r)}
 private event(r:Room,p:IP,kind:FeedItem['kind'],text:string,members?:string[],participants?:string[]){const g=r.groups.find(g=>g.members.includes(p.id));r.feed.push({id:randomUUID(),groupId:g?.id??'',visibleMemberIds:[...(members??g?.members??[p.id])],playerId:p.id,colorId:p.colorId,nickname:p.nickname,kind,text,names:kind==='merge'?participants?.map(id=>({nickname:r.players.get(id)!.nickname,colorId:r.players.get(id)!.colorId})):undefined,createdAt:Date.now(),roundId:r.roundId})} private submissionFeed(r:Room,p:IP,word:string){this.event(r,p,'submission',word)}
 private async chat(s:S,x:{text:string;roundId:string},a:A<null>){const f=this.found(s);if(!f||f.r.phase!=='writing'||!this.fresh(f.r,x.roundId))return fail(a,'只能在写词时聊天。');const g=f.r.groups.find(g=>g.members.includes(f.p.id)),text=x.text.trim().slice(0,200);if(!text)return fail(a,'请输入聊天内容。');if(await sensitiveReject(a,text,this.openid(s),MSG_SEC_CHECK_SCENE.chat))return;this.event(f.r,f.p,'chat',text);ok(a,null);this.broadcast(f.r)}
private clearOfflineTimer(id:string){clearTimeout(this.offlineTimers.get(id));this.offlineTimers.delete(id)}
private removePlayer(r:Room,id:string){this.clearOfflineTimer(id);const removed=r.proposals.filter(p=>p.memberIds.includes(id));for(const p of removed)r.proposalHistory.push({proposal:structuredClone(p),status:'invalidated',decidedBy:id,decidedAt:Date.now()});r.proposals=r.proposals.filter(p=>!p.memberIds.includes(id));r.groups=r.groups.map(g=>{const members=g.members.filter(v=>v!==id);return{...g,members,memberNames:members.map(v=>r.players.get(v)?.nickname??v)}}).filter(g=>g.members.length>1);if(removed.length)r.proposalVersion++;}private rematch(s:S,x:{gameId:string},a:A<null>){const f=this.found(s);if(!f||f.r.phase!=='ended'||x?.gameId!==f.r.gameId)return fail(a,'游戏已过期或尚未结束。');if(!f.p.returnedToLobby){f.p.returnedToLobby=true;f.p.ready=false}ok(a,null);this.broadcast(f.r)}private leave(s:S,a:A<null>){const f=this.found(s);if(!f)return fail(a,'不在房间。');this.sessions.delete(s.id);s.leave(f.r.code);this.depart(f.r,f.p.id);ok(a,null)}
 /** 主动退出和离线超时共用清理逻辑，空房间立即回收。 */
 private depart(r:Room,id:string){
 r.players.delete(id);
 if(r.ownerId===id)r.ownerId=r.players.keys().next().value??'';
 this.removePlayer(r,id);
 if(!r.players.size){clearTimeout(r.timer);this.rooms.delete(r.code)}else this.afterPlayerLeft(r);
 }
 private afterPlayerLeft(r:Room){
 if((r.phase==='writing'||r.phase==='reveal')&&r.players.size<MIN_PLAYERS){
  if(r.phase==='writing'){this.reveal(r,'player-left');return}
  clearTimeout(r.timer);r.deadline=null;r.nextRoundAt=null;
  r.phase='ended';r.endReason='insufficient-players';r.result=structuredClone(this.state(r));
 }else if(r.phase==='writing'&&[...r.players.keys()].every(id=>r.submissions.some(s=>s.playerId===id))){this.reveal(r,'all-submitted');return}
 this.broadcast(r);this.tryStart(r);
 }
 /** 房主移出其他玩家：先通知并断开目标连接，再清理其游戏数据；写词阶段踢人后若全员已提交则立即揭晓。 */
 private kick(s:S,x:{playerId:string},a:A<null>){const f=this.found(s);if(!f)return fail(a,'不在房间。');if(f.r.ownerId!==f.p.id)return fail(a,'只有房主可以移出玩家。');if(!x||typeof x.playerId!=='string')return fail(a,'无效请求。');if(x.playerId===f.p.id)return fail(a,'不能移出自己。');const target=f.r.players.get(x.playerId);if(!target)return fail(a,'未找到该玩家。');const targetSocket=target.socketId?this.connections.get(target.socketId):undefined;targetSocket?.emit('room:kicked',{reason:'你已被房主移出房间。'});if(target.socketId){this.sessions.delete(target.socketId);targetSocket?.leave(f.r.code);targetSocket?.disconnect(true)}this.depart(f.r,target.id);ok(a,null)}private disconnect(s:S){this.connections.delete(s.id);const f=this.found(s);if(!f||f.p.socketId!==s.id)return;f.p.connected=false;f.p.socketId=undefined;this.sessions.delete(s.id);
 this.clearOfflineTimer(f.p.id);
 const timer=setTimeout(()=>{
  if(this.offlineTimers.get(f.p.id)!==timer)return;
  this.offlineTimers.delete(f.p.id);
  if(this.rooms.get(f.r.code)===f.r&&f.r.players.get(f.p.id)===f.p&&!f.p.connected)this.depart(f.r,f.p.id);
 },OFFLINE_TIMEOUT_MS);
 timer.unref();this.offlineTimers.set(f.p.id,timer);
 this.broadcast(f.r)}private state(r:Room,playerId?:string):RoomState{const live=r;const view=this.inLobby(live,live.players.get(playerId??'')??({returnedToLobby:false} as IP))?'lobby':live.phase;if(view==='ended'&&r.result)r={...r,players:new Map(r.result.players.map(p=>[p.id,({...p,connected:live.players.get(p.id)?.connected??false} as IP)])),settings:r.result.settings,groups:r.result.currentGroups,history:r.result.history,submissions:r.result.visibleSubmissions,feed:r.result.currentFeed};const groups=view==='lobby'?[]:r.groups,visible=(i:FeedItem)=>playerId===undefined||(i.visibleMemberIds?.includes(playerId)??false),allowed=(p:GroupProposal)=>playerId===undefined||p.memberIds.includes(playerId);const feed=r.feed.filter(visible);const history=r.history.map(h=>({...h,feed:h.feed.filter(visible),proposals:h.proposals.filter(d=>allowed(d.proposal)),proposalSnapshots:h.proposalSnapshots.filter(allowed)}));return{view,gameId:live.gameId,code:r.code,ownerId:r.ownerId,phase:r.phase,serverNow:Date.now(),players:[...r.players.values()].map(({reconnectToken:_,socketId:__,...p})=>p),settings:r.settings,round:r.round,roundId:r.roundId,proposalVersion:r.proposalVersion,deadline:r.deadline,nextRoundAt:r.nextRoundAt,lockedWord:r.submissions.find(s=>s.playerId===playerId)?.word,submittedPlayerIds:r.submissions.filter(s=>r.players.has(s.playerId)).map(s=>s.playerId),currentGroups:groups,proposals:r.proposals.filter(allowed),visibleSubmissions:r.phase==='writing'?[]:r.submissions,currentFeed:feed,history,endReason:r.endReason,winnerWord:r.winnerWord}}private broadcast(r:Room){for(const p of r.players.values())if(p.socketId)this.connections.get(p.socketId)?.emit('room:state',this.state(r,p.id))}
}
