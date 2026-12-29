import { sql } from 'drizzle-orm';

// Raw Drizzle node-postgres execution deliberately passes TIMESTAMPTZ values
// through as strings. Supply explicit UTC millisecond text at the SQL boundary
// instead of asserting an unconverted raw value is a JavaScript Date.
export const ledgerFixtureClockSql=sql`
  WITH moment AS (SELECT clock_timestamp() AS ts)
  SELECT to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
    to_char((date_trunc('month',ts AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS month_start FROM moment
`;
function parseUtcMs(raw:unknown):Date {
  if(typeof raw!=='string'||! /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw))
    throw new Error('Invalid fixture UTC clock representation');
  const date=new Date(raw);
  if(!Number.isFinite(date.getTime())||date.toISOString()!==raw)throw new Error('Invalid fixture UTC clock value');
  return date;
}
const moscowParts=new Intl.DateTimeFormat('en-US',{
  timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
});
function parts(date:Date) {
  return Object.fromEntries(moscowParts.formatToParts(date).map(part=>[part.type,part.value]));
}
export function parseLedgerFixtureClock(rows:readonly Record<string,unknown>[]):{now:Date;month:Date} {
  if(rows.length!==1)throw new Error('Invalid fixture clock row count');
  const now=parseUtcMs(rows[0].ts),month=parseUtcMs(rows[0].month_start);
  const a=parts(now),b=parts(month);
  if(month>now||a.year!==b.year||a.month!==b.month||b.day!=='01'||b.hour!=='00'||b.minute!=='00'||
    b.second!=='00'||month.getUTCMilliseconds()!==0)throw new Error('Invalid fixture Moscow month boundary');
  return {now,month};
}
