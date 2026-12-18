export async function submitIndexFollowup({id,revision,urls,submit,message,projectId},api) {
  submit.disabled=true;
  try {
    const list=urls.value.split('\n').map(value=>value.trim()).filter(Boolean);
    const result=await api('/v1/index-followups',{method:'POST',body:JSON.stringify({id:id.value,projectId,sourceRevision:revision.value,urls:list})});
    if(result.created){
      message.textContent=`${result.total} URLs queued. The production Search Console workflow collects the baseline before scheduling Day 3 and Day 7.`;
    }else{
      message.textContent=`Existing cohort: baseline ${result.baselineStatus}${result.rounds.map(round=>`; day ${round.days} ${round.status}`).join('')}. Use a new cohort ID for a new measurement.`;
      submit.disabled=false;
    }
  }catch(error){
    message.textContent=error instanceof Error?error.message:'Cohort enrollment unavailable.';
    submit.disabled=false;
  }
}
