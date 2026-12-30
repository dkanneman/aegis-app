import test from 'node:test'
import assert from 'node:assert/strict'
import {routineRows,timeUntil} from '../app/pepper/family-day-model.ts'

test('Family routines alternate with explicit owners on the correct weekdays across daylight saving time',()=>{
  const work=routineRows('Table\nDishes\nTable','2027-03-12','A','B','weekday')
  assert.equal(work.length,10)
  assert.deepEqual(work.slice(0,4).map(r=>[r.owner_member_id,r.due_date]),[
    ['A','2027-03-12'],['B','2027-03-12'],['B','2027-03-15'],['A','2027-03-15']])
  assert.deepEqual(routineRows('Reset','2027-03-10','A','','weekend').map(r=>r.due_date),['2027-03-13','2027-03-14'])
})
test('Chore groups need a real date, assigned members, bounded length and distinct rotation',()=>{
  for(const args of [['Reset','2027-02-30','A',''],['Reset','2027-03-10','A','A'],
    ['Reset','2027-03-10','',''],['a\nb\nc\nd\ne','2027-03-10','A','']])
    assert.deepEqual(routineRows(...args,'daily'),[])
})
test('Activity countdown uses elapsed time even when local time skips an hour',()=>{
  const now=Date.parse('2027-03-14T01:45:00-08:00')
  assert.equal(timeUntil('2027-03-14T03:15:00-07:00',now),'In 30 min')
  assert.equal(timeUntil('2027-03-14T04:15:00-07:00',now),'In 1 hr 30 min')
  assert.equal(timeUntil('2027-03-14T01:43:00-08:00',now),'Happening now')
})
