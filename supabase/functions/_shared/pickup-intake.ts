import type postgres from 'npm:postgres@3.4.7'
import {schoolNotice,type Student} from './school-notice.ts'

type Tx = postgres.TransactionSql
export type SchoolMail = {id:string;threadId:string;sender:string;subject:string;body:string;received_at:string}

export async function schoolStudents(sql: ReturnType<typeof postgres>,household:string) {
  return sql<Student[]>`
    select distinct on (m.id) m.id,m.display_name,p.school_name,p.timezone
    from private.school_profiles p join public.household_members m on m.id=p.student_member_id and m.household_id=p.household_id
    where p.household_id=${household}::uuid and m.role in ('child','teen') and m.active and m.removed_at is null
      and p.first_day<=current_date+90 and p.last_day>=current_date-7
    order by m.id,p.first_day desc`
}

export async function saveSchoolNotices(tx:Tx,connection:{id:string;member_id:string;household_id:string;email:string},
  students:Student[], messages:SchoolMail[]) {
  for (const mail of messages) {
    const hint = schoolNotice(mail, students)
    if (!hint || !students.length) continue
    const url='https://mail.google.com/mail/?authuser='+encodeURIComponent(connection.email)+'#all/'+encodeURIComponent(mail.threadId||mail.id)
    await tx`
      with pending as (
        insert into private.school_notices(connection_id,message_id,received_at,subject,sender,source_url,hint)
        select c.id,${mail.id},${mail.received_at},${mail.subject.slice(0,240)},${mail.sender.slice(0,220)},${url},${tx.json(hint)}
        from private.planning_source_connections c join public.household_members m on m.id=c.member_id and m.household_id=c.household_id
        where c.id=${connection.id} and c.capability='gmail' and m.id=${connection.member_id} and c.household_id=${connection.household_id}
          and m.active and m.removed_at is null and m.role in ('adult','adult_admin')
        on conflict do nothing returning id
      ) insert into private.pickup_alerts(recipient_id,notice_id) select ${connection.member_id},id from pending`
  }
}
