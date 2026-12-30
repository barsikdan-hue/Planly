// Shared pure title normalization for the editor and locked provider graph.
// Local conservative single-line bound, not an asserted VK platform maximum.
export const VK_VIDEO_TITLE_MAX_CODEPOINTS=100;
export function isVkVideoTitle(value:unknown):value is string {
  return typeof value==='string'&&value.length>0&&value.length<=2*VK_VIDEO_TITLE_MAX_CODEPOINTS&&value===value.trim()&&
    !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)&&
    [...value].length<=VK_VIDEO_TITLE_MAX_CODEPOINTS&&![...value].some(c=>c.length===1&&/[\uD800-\uDFFF]/.test(c));
}
/** Use the trusted locked post title, then its first non-blank caption line.
 * Do not derive from original filenames; they may contain private metadata. */
export function deriveVkVideoTitle(postTitle:unknown,effectiveText:unknown):string {
  for(const source of [postTitle,effectiveText]){
    if(typeof source!=='string')continue;
    for(const line of source.slice(0,4096).split(/[\r\n\u2028\u2029]+/)){
      const safe=[...line.replace(/[\x00-\x1f\x7f-\x9f]/g,' ').replace(/\s+/gu,' ').trim()].filter(c=>c.length!==1||!/[\uD800-\uDFFF]/.test(c)).slice(0,VK_VIDEO_TITLE_MAX_CODEPOINTS).join('').trim();
      if(isVkVideoTitle(safe))return safe;
    }
  }
  return 'Видео Lentaro';
}
