import type { Media, Post } from '../planner.ts';
import { isSocialAccountUsable, type SocialAccountDto } from '../contracts/planner.ts';
import type { PublicationContentIssue } from '../publication-content.ts';

// A server-provided display capability, not authority to send. Server still
// verifies media bytes, current destination, permission and the durable action.
export type VkVideoAction = 'VIDEO_AND_WALL';
export function composerVkVideo(draft: Pick<Post,'networks'|'mediaIds'|'text'|'overrides'>, media: readonly Media[], account?: SocialAccountDto) {
  const selected=draft.networks.includes('vk')&&(media.some(item=>item.type.startsWith('video/'))||draft.mediaIds.length!==media.length);
  const invalid=(code:string,message:string):{selected:true;action?:undefined;issue:PublicationContentIssue}=>({selected:true,issue:{code,message}});
  if(!selected)return {selected:false as const,action:undefined,issue:null};
  if(draft.mediaIds.length!==media.length)return invalid('VK_VIDEO_MEDIA_COUNT','VK: дождись загрузки всех выбранных файлов.');
  if(account?.vkVideoWallAvailable!==true||!isSocialAccountUsable(account))return invalid('VK_VIDEO_DISABLED','Видео в VK через Lentaro пока не публикуется. Сними выбор VK самостоятельно или замени видео.');
  if(media.length!==1)return invalid('VK_VIDEO_MEDIA_COUNT','VK: выбери ровно один MP4, без других файлов.');
  if(media[0]?.type!=='video/mp4')return invalid('VK_VIDEO_MEDIA_FORMAT','VK: выбери видео MP4.');
  if(!Number.isSafeInteger(media[0].size)||media[0].size<=0||media[0].size>20*1024*1024)return invalid('VK_VIDEO_MEDIA_SIZE','VK: видео MP4 должно быть непустым и не больше 20 МБ.');
  if((draft.overrides.vk??draft.text.trim()).length>4000)return invalid('VK_VIDEO_CONTENT_LIMIT','VK: подпись к видео не должна превышать 4000 символов.');
  return {selected:true as const,action:'VIDEO_AND_WALL' as const,issue:null};
}
