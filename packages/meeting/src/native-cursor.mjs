// Feishu returns a continuation token even when the current page is the last
// page. Keep it to receive later events; do not rebuild a window from speech end
// times, because publication can lag speech and revisions can arrive later.
export class NativeEventCursor {
  // 重启恢复依赖持久 checkpoint 接线：注入 {token,since} 时从断点继续；
  // 无 checkpoint 时维持现行为（从 now 开始），不重放历史。
  constructor(meetingId, startedAt = Date.now(), checkpoint = null) {
    this.meetingId = meetingId;
    if (checkpoint && typeof checkpoint.token === 'string' && checkpoint.token) {
      this.token = checkpoint.token;
      this.since =
        typeof checkpoint.since === 'string' && checkpoint.since
          ? checkpoint.since
          : String(Math.floor(startedAt / 1000) - 1);
    } else {
      this.since = String(Math.floor(startedAt / 1000) - 1);
      this.token = null;
    }
  }
  params() {
    return {
      meeting_id: this.meetingId,
      page_size: 100,
      user_id_type: 'open_id',
      ...(this.token ? { page_token: this.token } : { start_time: this.since }),
    };
  }
  // 校验响应形状并返回假想 accept 后的下一页参数；不改动当前游标。
  // 发送方用它构造 envelope 的 cursorAfter，确认后才真正 accept。
  preview(data) {
    if (!data || !Array.isArray(data.events)) throw Error('Invalid caption response');
    if (data.has_more && (!data.page_token || data.page_token === this.token)) throw Error('Invalid caption cursor');
    if (data.page_token !== undefined && data.page_token !== null && typeof data.page_token !== 'string')
      throw Error('Invalid caption cursor');
    return data.page_token ? { page_token: data.page_token } : { start_time: this.since };
  }
  accept(data) {
    const next = this.preview(data);
    if (next.page_token) this.token = next.page_token;
  }
}
