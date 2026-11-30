// Feishu returns a continuation token even when the current page is the last
// page. Keep it to receive later events; do not rebuild a window from speech end
// times, because publication can lag speech and revisions can arrive later.
export class NativeEventCursor {
  constructor(meetingId,startedAt=Date.now()){
    this.meetingId=meetingId;this.since=String(Math.floor(startedAt/1000)-1);this.token=null;
  }
  params(){return {meeting_id:this.meetingId,page_size:100,user_id_type:'open_id',...(this.token?{page_token:this.token}:{start_time:this.since})};}
  accept(data){
    if(!data||!Array.isArray(data.events))throw Error('Invalid caption response');
    if(data.has_more&&(!data.page_token||data.page_token===this.token))throw Error('Invalid caption cursor');
    if(data.page_token!==undefined&&data.page_token!==null&&typeof data.page_token!=='string')throw Error('Invalid caption cursor');
    if(data.page_token)this.token=data.page_token;
  }
}
