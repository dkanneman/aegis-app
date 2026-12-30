export type ChoreRow={title:string;due_date:string;owner_member_id:string};
export function routineRows(names:string,first:string,owner:string,second:string,pattern:string):ChoreRow[] {
  const titles=Array.from(new Set(names.split("\n").map(t=>t.trim()).filter(Boolean)));
  const start=new Date(first+"T12:00Z");
  if (!owner || owner===second || !titles.length || titles.some(t=>t.length>240)
    || !Number.isFinite(start.getTime()) || start.toISOString().slice(0,10)!==first) return [];
  const rows:ChoreRow[]=[];
  let occurrence=0;
  for(let i=0;i<(pattern==="once"?1:7);i++){
    const day=new Date(start.getTime()+i*86400000);
    const weekend=[0,6].includes(day.getUTCDay());
    if((pattern==="weekend" && !weekend)||(pattern==="weekday" && weekend)) continue;
    titles.forEach((title,j)=>rows.push({title,due_date:day.toISOString().slice(0,10),
      owner_member_id:second && (occurrence+j)%2 ? second : owner}));
    occurrence++;
  }
  return rows.length<=30?rows:[];
}

export function timeUntil(starts:string,now:number) {
  const minutes=Math.ceil((Date.parse(starts)-now)/60000);
  if(!(minutes>0))return "Happening now";
  const remainder=minutes%60;
  return minutes<60?"In "+minutes+" min":"In "+Math.floor(minutes/60)+" hr"+(remainder?" "+remainder+" min":"");
}
