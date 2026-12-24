import test from 'node:test'
import assert from 'node:assert/strict'
import {schoolNotice} from '../supabase/functions/_shared/school-notice.ts'

const school = {id:'student1',school_name:'Harbor Elementary',display_name:'Alex',timezone:'America/Los_Angeles'}
const mail = {sender:'Harbor Elementary',subject:'School minimum day',body:'Students will be dismissed at noon today instead of 3 PM.', received_at:'2026-10-08T01:00:00Z'}

test('early dismissal uses the message date in school time and discards the superseded time',()=>{
  assert.deepEqual(schoolNotice(mail,[school]),{student_id:'student1',date:'2026-10-07',time:'12:00'})
  assert.deepEqual(schoolNotice({...mail,body:'Early release tomorrow at 1:15 p.m.'},[school]),{student_id:'student1',date:'2026-10-08',time:'13:15'})
})
test('a name disambiguates siblings, conflicting dates and times require parent review',()=>{
  const sibling={...school,id:'student2',display_name:'Sam'}
  assert.equal(schoolNotice(mail,[school,sibling]).student_id,null)
  const hint=schoolNotice({...mail,body:'Sam will be dismissed on October 12, 2026 at 1 pm or 2 pm.'},[school,sibling])
  assert.deepEqual(hint,{student_id:'student2',date:'2026-10-12',time:null})
  assert.equal(schoolNotice({...mail,body:'School pickup moved to noon on 10/12/2026 or 10/13/2026'},[school]).date,null)
})
test('an unrecognized school, ambiguous time or unspecific date cannot pick a ride silently',()=>{
  assert.deepEqual(schoolNotice({...mail,sender:'School',body:'Early dismissal at 2 on Friday.'},[school]),{student_id:null,date:null,time:null})
  assert.equal(schoolNotice({...mail,subject:'Shopping',body:'Please review your recent purchase.'},[school]),null)
  assert.equal(schoolNotice({...mail,sender:'Shop',subject:'Order update',body:'Your pickup moved to tomorrow.'},[school]),null)
})
test('relative date survives DST and year changes',()=>{
  for(const [received_at,date] of [['2026-03-08T07:15:00Z','2026-03-08'],['2027-01-01T07:00:00Z','2027-01-01']])
    assert.equal(schoolNotice({...mail,received_at,body:'Pickup moved to noon tomorrow.'},[school]).date,date)
})
