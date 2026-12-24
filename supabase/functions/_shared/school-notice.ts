export type Student = {id:string; school_name:string; display_name:string; timezone:string}
type Mail = {sender:string; subject:string; body:string; received_at:string}

const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ')
function dateHint(text:string, received:string, zone:string) {
  const today = new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(received))
  const dates = new Set<string>()
  if (/\btoday\b/i.test(text)) dates.add(today)
  if (/\btomorrow\b/i.test(text)) dates.add(new Date(Date.parse(today)+86400000).toISOString().slice(0,10))
  for (const match of text.matchAll(/\b(?:(jan\w*|feb\w*|mar\w*|apr\w*|may|jun\w*|jul\w*|aug\w*|sep\w*|oct\w*|nov\w*|dec\w*)\s+|(\d{1,2})\/)(\d{1,2})(?:st|nd|rd|th)?(?:(?:,\s*|\/|\s+)(20\d\d))?\b/gi)) {
    const month = match[1] ? months.indexOf(match[1].slice(0,3).toLowerCase())+1 : Number(match[2])
    const date = [match[4] || today.slice(0,4),String(month).padStart(2,'0'),match[3].padStart(2,'0')].join('-')
    if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date) return null
    dates.add(date)
  }
  return dates.size===1 ? [...dates][0] : null
}

// These are hints to the recipient. No message can authorize a shared write.
export function schoolNotice(mail:Mail, students:Student[]) {
  const text = [mail.subject, mail.body.split(/\n(?:On .+ wrote:|From:|>)/i)[0]].join(' ')
  if (!/\b(?:dismiss(?:ed|al|ing)?|early[ -]release|minimum[ -]day|half[ -]day|shortened day|pick[ -]?up (?:has been )?(?:moved|changed|rescheduled))\b/i.test(text)) return null
  const context = (' '+mail.sender+' '+text+' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ')
  const mentions = (value:string) => value.trim().length>1 && context.includes(' '+value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()+' ')
  const schools = students.filter(s=>mentions(s.school_name))
  if (!schools.length && !/\b(?:school|elementary|district|academy|campus|student[s]?|dismissal bell|principal|minimum day)\b/i.test(context)) return null
  const named = students.filter(s=>mentions(s.display_name))
  const matches = named.length ? schools.filter(s=>named.includes(s)) : schools
  const student = matches.length===1 ? matches[0] : null
  const times = new Set<string>()
  const current = text.replace(/\binstead of\s+(?:noon|\d{1,2}(?::\d\d)?\s*[ap]\.?m\.?)/gi,'')
  for (const match of current.matchAll(/\b(?:noon|(1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])\.?m)\b/gi)) {
    const hour=match[1] ? Number(match[1])%12+(match[3].toLowerCase()==='p'?12:0) : 12
    times.add(String(hour).padStart(2,'0')+':'+(match[2] || '00'))
  }
  return {student_id:student?.id || null,date:dateHint(text,mail.received_at,student?.timezone || 'America/Los_Angeles'),time:times.size===1?[...times][0]:null}
}
