import {test} from 'node:test'
import assert from 'node:assert/strict'
import {dateAt,dayView,packList} from '../app/pepper/my-day-model.ts'

const zone='America/Los_Angeles'
const day={today:'2026-12-30',zone,tasks:[
  {id:1,status:'completed',due_date:'2026-12-29'},
  {id:2,status:'open',due_date:'2026-12-31'},
  {id:3,status:'open',due_date:null},
  {id:4,status:'open',due_date:'2027-01-02'},
],events:[
  {id:3,starts_at:'2026-12-31T08:00:00Z'},
  {id:1,starts_at:'2026-12-30T16:15:00Z'},
  {id:2,starts_at:'2026-12-30T22:00:00Z',ends_at:'2026-12-30T23:00:00Z'},
]}
test('My Day separates earlier, ongoing and next-day commitments and never schedules a task',()=>{
  const now=Date.parse('2026-12-30T22:30Z')
  const view=dayView(day,false,now)
  assert.equal(view.next.id,2)
  assert.deepEqual(view.earlier.map(e=>e.id),[1])
  assert.deepEqual(view.tasks.map(t=>t.id),[1,3])
  assert.ok(view.tasks.every(t=>!t.scheduled_for))
  const tomorrow=dayView(day,true,now)
  assert.equal(tomorrow.next.id,3)
  assert.deepEqual(tomorrow.tasks.map(t=>t.id),[2])
})
test('Pacific dates cover both DST changes and the year boundary',()=>{
  assert.equal(dateAt('2026-03-09T06:59Z',zone),'2026-03-08')
  assert.equal(dateAt('2026-03-09T07:00Z',zone),'2026-03-09')
  assert.equal(dateAt('2026-11-02T07:59Z',zone),'2026-11-01')
  assert.equal(dateAt('2026-11-02T08:00Z',zone),'2026-11-02')
  assert.equal(dayView({...day,today:'2026-12-31'},true,0).key,'2027-01-01')
})
test('Packing uses only explicit lists and keeps instructions intact',()=>{
  assert.deepEqual(packList('Meet near gate B\nBring: shoes, bag; shoes\nPack: lunch'),{gear:['shoes','bag','lunch'],note:'Meet near gate B'})
  assert.deepEqual(packList('Ask before practice'),{gear:[],note:'Ask before practice'})
})
