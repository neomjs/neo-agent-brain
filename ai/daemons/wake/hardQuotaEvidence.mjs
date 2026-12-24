/**
 * @module ai/daemons/wake/hardQuotaEvidence
 * @summary Reduce an already authenticated provider error to a seat-local capacity reading.
 * Callers must supply a provider error boundary, never user/assistant/tool transcript text.
 * Raw error bodies, accounts and local paths do not leave the host. A generic 429, short
 * request-rate throttle, overload or failed turn is NOT evidence that a plan is exhausted.
 */

const HARD_PATTERNS = {
    claude         : /(?:^|API Error:\s*)you(?:['’]ve| have) hit your (?:usage |subscription |weekly |five.hour )?limit\b|\b(?:weekly|five.hour|subscription|usage) (?:usage )?limit (?:reached|exhausted)\b/i,
    'codex-desktop': /\byou(?:['’]ve| have) hit your usage limit\b|\bquota exceeded\. check your plan and billing details\b/i,
    antigravity    : /\b(?:you (?:have |have already )?(?:exhausted|reached) (?:your |the )?(?:model |usage )?quota|(?:model |usage |subscription )quota (?:has been )?(?:exhausted|reached|exceeded))\b/i
};
const MONTHS   = new Map('jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').map((month,index) => [month,index+1]));
const WEEKDAYS = new Map('sun mon tue wed thu fri sat'.split(' ').map((day,index) => [day,index]));

/** @summary A real calendar tuple; JS Date alone silently normalizes malformed dates. */
function calendarMs(year,month,day,hour,minute,second=0) {
    if (![year,month,day,hour,minute,second].every(Number.isInteger) || year < 1000 || year > 9999 ||
        month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
    const value = Date.UTC(year,month-1,day,hour,minute,second), date = new Date(value);
    return date.getUTCFullYear() === year && date.getUTCMonth() === month-1 && date.getUTCDate() === day ? value : null
}
function partsAt(epoch,zone) {
    const format = new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric',hourCycle:'h23'});
    const values = Object.fromEntries(format.formatToParts(new Date(epoch)).filter(part=>part.type!=='literal').map(part=>[part.type,Number(part.value)]));
    return [values.year,values.month,values.day,values.hour,values.minute,values.second]
}
/** @summary Maps a wall clock to one instant only. DST folds and gaps refuse without an explicit offset. */
function wallInstant(tuple,zone) {
    const wall = calendarMs(...tuple);
    if(wall===null||typeof zone!=='string'||!zone)return null;
    try{
        const offsets = new Set([-36,-12,0,12,36].map(hours=>{
            const epoch = wall+hours*3600000;
            return calendarMs(...partsAt(epoch,zone))-epoch
        }));
        const matches = [...offsets].map(offset=>wall-offset).filter(epoch=>partsAt(epoch,zone).every((part,index)=>part===tuple[index]));
        return matches.length===1?matches[0]:null
    }catch{return null}
}
function hourOf(value,modifier){
    const hour = Number(value);
    if(!modifier)return hour;
    if(hour<1||hour>12)return -1;
    return hour%12+(modifier.toLowerCase()==='pm'?12:0)
}

/**
 * @summary Parses an explicit reset instant or a provider's date/time suffix in its known timezone.
 * Time-only formatting refers to the observation's local day; a past time is unknown, not tomorrow.
 * @param {String} text The actual provider reset suffix.
 * @param {Object} options
 * @param {String|Date|Number} options.observedAt Time of the provider observation.
 * @param {String|null} [options.timeZone=null] The evidenced renderer timezone, not a guessed UTC.
 * @returns {String|null} Future UTC ISO instant or null.
 */
export function parseQuotaReset(text,{observedAt,timeZone=null}={}){
    const now = new Date(observedAt).getTime();
    if(typeof text!=='string'||!Number.isFinite(now)||text.length>256)return null;
    const source = text.trim().replace(/\.$/,'');
    const exact  = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/i.exec(source);
    let at;
    if(exact){
        const tuple = exact.slice(1,7).map((value,index)=>index===5&&value===undefined?0:Number(value));
        at=calendarMs(...tuple)===null?null:Date.parse(source)
    }else{
        const zoned = /\s*\(([A-Za-z0-9_+/-]+)\)$/.exec(source),
              zone  = zoned?.[1]??timeZone,
              label = zoned?source.slice(0,zoned.index).trim():source,
              date  = /^([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(label),
              time  = /^(?:(today|tomorrow)\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(label);
        if(date){
            const month = MONTHS.get(date[1].slice(0,3).toLowerCase());
            const tuple = [Number(date[3]),month,Number(date[2]),hourOf(date[4],date[6]),Number(date[5]??0),0];
            at=wallInstant(tuple,zone)
        }else if(time&&zone){
            try{
                const [year,month,day] = partsAt(now,zone),
                      tomorrow         = new Date(Date.UTC(year,month-1,day)+(time[1]?.toLowerCase()==='tomorrow'?86400000:0)),
                      tuple            = [tomorrow.getUTCFullYear(),tomorrow.getUTCMonth()+1,tomorrow.getUTCDate(),hourOf(time[2],time[4]),Number(time[3]??0),0];
                at=wallInstant(tuple,zone)
            }catch{return null}
        }else return null
    }
    return Number.isFinite(at)&&at>now?new Date(at).toISOString():null
}

/**
 * @summary Operator-declared Claude weekly wall-clock rule: e.g. "Mon 09:00 Europe/Berlin".
 * No static rule is inferred, and no caller uses this for Codex or Antigravity.
 * @param {String} rule Weekday, 24-hour time, IANA timezone.
 * @param {String|Date|Number} observedAt Actual full weekly usage sample timestamp.
 * @returns {String|null}
 */
export function nextClaudeWeeklyReset(rule,observedAt){
    const now = new Date(observedAt).getTime(),match=typeof rule==='string'&&/^([A-Za-z]{3})\s+(\d{2}):(\d{2})\s+([A-Za-z0-9_+/-]+)$/.exec(rule.trim());
    if(!match||!Number.isFinite(now))return null;
    const dayOfWeek = WEEKDAYS.get(match[1].toLowerCase()),zone=match[4];
    if(dayOfWeek===undefined)return null;
    try{
        const [year,month,day] = partsAt(now,zone),today=Date.UTC(year,month-1,day),
              days             = (dayOfWeek-new Date(today).getUTCDay()+7)%7;
        for(const offset of [days,days+7]){
            const date = new Date(today+offset*86400000),
                  at   = wallInstant([date.getUTCFullYear(),date.getUTCMonth()+1,date.getUTCDate(),Number(match[2]),Number(match[3]),0],zone);
            // Refuse ambiguous/nonexistent local time rather than shifting a reset.
            if(at===null)return null;
            if(at>now)return new Date(at).toISOString()
        }
    }catch{return null}
    return null
}

/**
 * @summary Normalizes ONLY explicit hard-quota rejections from a harness-owned error field.
 * @param {Object} options
 * @param {'claude'|'codex-desktop'|'antigravity'} options.family Harness family.
 * @param {String} options.message Provider-authored error text (not a response item).
 * @param {String|Date|Number} options.observedAt Actual record timestamp.
 * @param {String|null} [options.timeZone=null] Known renderer zone.
 * @returns {Object|null} Capacity reading, or null for non-hard/ambiguous evidence.
 */
export function hardQuotaCapacity({family,message,observedAt,timeZone=null}={}){
    const date = new Date(observedAt),pattern=Object.hasOwn(HARD_PATTERNS,family)?HARD_PATTERNS[family]:null;
    if(!pattern||typeof message!=='string'||message.length>8192||!pattern.test(message)||!Number.isFinite(date.getTime()))return null;
    const suffix   = /(?:try again at|resets(?: at| on)?)\s+([^\n]+)$/i.exec(message.trim())?.[1],
          resetsAt = suffix?parseQuotaReset(suffix,{observedAt:date,timeZone}):null;
    return {observedAt:date.toISOString(),source:family+'-rate-limit-observer',
        windows:[{kind:'seat-quota',percentUsed:100,...(resetsAt?{resetsAt}:{})}]}
}
