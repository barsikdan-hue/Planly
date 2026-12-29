// Server-reserved non-UUID Post creation identity. Public Post keys are UUIDs,
// so ordinary create requests can never mint or replay a test-calendar marker.
const prefix='lentaro:test-plan:v1:';
export const hasTestCalendarMarker=(value:unknown):value is string=>typeof value==='string'&&value.startsWith(prefix);
export function testCalendarCreationKey(operationId:string):string {
 if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId))throw new Error('Invalid test calendar operation');
 return prefix+operationId;
}
export const testCalendarReadOnlyReason='Черновик с датой. Он не отправится автоматически. Для настоящей публикации создай отдельный пост.';
