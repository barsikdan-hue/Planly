// Pure offline formatting bridge; never grants dispatch authority, consumes a
// provider token, resolves an upload URL, sends, retries or updates stage state.
// The repository wrapper obtains the caption ONLY from its locked graph.
import { checkedVkVideoEffectKindForFormatting, type VkVideoStage } from './stage-machine.ts';
import { encodeVkVideoMethod, encodeVkVideoUpload } from './wire-format.ts';
type Video=Readonly<{ownerId:number;videoId:number}>;
type Wall=Readonly<{ownerId:number;postId:number}>;
type ReplyExpectation =
 | {kind:'allocate'|'post';groupId:number}
 | {kind:'upload'|'read-video';groupId:number;video:Video}
 | {kind:'read-wall';groupId:number;video:Video;wall:Wall};
type ReviewRequest = {kind:'METHOD';method:ReturnType<typeof encodeVkVideoMethod>['method'];form:string}
 | {kind:'MULTIPART';body:FormData};
export type VkVideoStageWirePlan =
 | {kind:'HOLD';code:'VK_VIDEO_WIRE_FENCE'|'VK_VIDEO_WIRE_INPUT'}
 | {kind:'FORMAT_ONLY';request:ReviewRequest;expectedReply:ReplyExpectation;sendAllowed:false};
function review(request:ReviewRequest,expectedReply:ReplyExpectation):VkVideoStageWirePlan {
 return {kind:'FORMAT_ONLY',request,expectedReply,sendAllowed:false};
}

export async function formatVkVideoStageEffect(state:VkVideoStage,effect:unknown,now:number,lockedGraphText:string,file?:File):Promise<VkVideoStageWirePlan>{
 try{
  const checkedKind=checkedVkVideoEffectKindForFormatting(state,effect,now);
  if(!checkedKind)return {kind:'HOLD',code:'VK_VIDEO_WIRE_FENCE'};
  const groupId=state.scope.groupId;
  const v=state.video, w=state.wall;
  const video=v?{ownerId:v.ownerId,videoId:v.videoId}:null;
  const wall=w?{ownerId:w.ownerId,postId:w.postId}:null;
  switch(checkedKind){
   case 'ALLOCATE':return review({kind:'METHOD',...encodeVkVideoMethod(groupId,{kind:'allocate'})},{kind:'allocate',groupId});
   case 'UPLOAD':
    if(!video||!file)return {kind:'HOLD',code:'VK_VIDEO_WIRE_INPUT'};
    return review({kind:'MULTIPART',body:await encodeVkVideoUpload(file,state.scope)},{kind:'upload',groupId,video});
   case 'READ_VIDEO':
    if(!video)return {kind:'HOLD',code:'VK_VIDEO_WIRE_INPUT'};
    return review({kind:'METHOD',...encodeVkVideoMethod(groupId,{kind:'read-video',video})},{kind:'read-video',groupId,video});
   case 'WALL_POST':
    if(!video)return {kind:'HOLD',code:'VK_VIDEO_WIRE_INPUT'};
    return review({kind:'METHOD',...encodeVkVideoMethod(groupId,{kind:'post',video,text:lockedGraphText,publicationId:state.scope.publicationId})},{kind:'post',groupId});
   case 'READ_WALL':
    if(!video||!wall)return {kind:'HOLD',code:'VK_VIDEO_WIRE_INPUT'};
    return review({kind:'METHOD',...encodeVkVideoMethod(groupId,{kind:'read-wall',wall})},{kind:'read-wall',groupId,video,wall});
  }
 }catch{return {kind:'HOLD',code:'VK_VIDEO_WIRE_INPUT'};}
}
