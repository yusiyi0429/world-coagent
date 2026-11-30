const NEXUS_ID = 'ou_00000000000000000000000000000001';
export class MeetingAudience {
  constructor({ meetingId, meetingNo, clock = Date.now } = {}) {
    Object.assign(this, { meetingId, meetingNo, clock });
    this.until = 0;
    this.version = 0;
    this.mode = 'operator_verified_short_lease';
    this.lastVerifiedAt = null;
    this.reason = 'not_verified';
  }
  get valid() {
    return this.clock() < this.until;
  }
  renew(until, mode) {
    if (!this.valid) this.version++;
    this.until = until;
    this.mode = mode;
    this.reason = null;
  }
  manual() {
    this.renew(this.clock() + 120000, 'operator_verified_short_lease');
  }
  revoke(reason = 'company_access_changed') {
    if (this.until) this.version++;
    this.until = 0;
    this.reason = reason;
  }
  observe({ meetingId, meetingNo, observedAt, meeting }) {
    if (
      !this.meetingId ||
      meetingId !== this.meetingId ||
      meetingNo !== this.meetingNo ||
      meeting?.id !== meetingId ||
      meeting?.meeting_no !== meetingNo
    )
      throw Error('Unexpected roster meeting');
    if (!Number.isFinite(observedAt) || this.clock() - observedAt > 10000 || observedAt > this.clock() + 1000)
      throw Error('Stale roster');
    if (meeting.status !== 2 || !Array.isArray(meeting.participants) || meeting.participants.length > 500) {
      this.revoke('meeting_roster_unavailable');
      return false;
    }
    const members = meeting.participants.filter((p) => p.status !== 4),
      ids = new Set(members.map((p) => p.id));
    // Company data is open when everyone in the meeting is an internal user of this tenant (Nexus included);
    // any external participant, phone dial-in or room device closes it.
    if (
      members.length < 2 ||
      members.length > 200 ||
      !ids.has(NEXUS_ID) ||
      members.some((p) => p.status !== 2 || p.user_type !== 1 || p.is_external !== false)
    ) {
      this.revoke('meeting_audience_changed');
      return false;
    }
    this.lastVerifiedAt = observedAt;
    this.renew(observedAt + 15000, 'platform_verified_live_roster');
    return true;
  }
}

// Fast/slow policy (confirmed by 林知远, 2026-10-18): company data is open by default in every
// meeting Nexus joins. It closes only when a fresh roster positively shows someone from outside the
// tenant (external user, guest, phone or SIP dial-in) and reopens once they leave. A failed or
// missing roster read changes nothing, so a flaky API never cuts Nexus off mid-sentence.
// Feishu VC user_type: 1 Lark user, 2 Rooms, 3 doc, 4 Neo, 5 Neo guest, 6 PSTN, 7 SIP.
const OUTSIDE_USER_TYPES = new Set([5, 6, 7]);
export const isOutsider = (p) => p.status !== 4 && (p.is_external === true || OUTSIDE_USER_TYPES.has(p.user_type));
export class OpenAudience {
  constructor({ meetingId, meetingNo, clock = Date.now } = {}) {
    Object.assign(this, { meetingId, meetingNo, clock });
    this.closed = false;
    this.version = 0;
    this.mode = 'default_open';
    this.reason = null;
    this.until = 0;
    this.lastVerifiedAt = null;
  }
  get valid() {
    return !this.closed;
  }
  close(reason) {
    if (!this.closed) this.version++;
    this.closed = true;
    this.reason = reason;
    this.mode = 'closed_outsider_present';
  }
  open() {
    this.closed = false;
    this.reason = null;
    this.mode = 'default_open';
  }
  // Leaving the meeting or an explicit manual close; a roster read failure never calls this.
  revoke(reason = 'company_access_changed') {
    this.close(reason);
  }
  manual() {
    this.open();
  }
  // Returns whether access is open after this observation.
  observe({ meetingId, meetingNo, observedAt, meeting }) {
    if (
      !this.meetingId ||
      meetingId !== this.meetingId ||
      meetingNo !== this.meetingNo ||
      meeting?.id !== meetingId ||
      meeting?.meeting_no !== meetingNo
    )
      throw Error('Unexpected roster meeting');
    if (!Number.isFinite(observedAt) || this.clock() - observedAt > 10000 || observedAt > this.clock() + 1000)
      throw Error('Stale roster');
    if (meeting.status !== 2 || !Array.isArray(meeting.participants)) return this.valid;
    this.lastVerifiedAt = observedAt;
    if (meeting.participants.some(isOutsider)) this.close('outsider_present');
    else this.open();
    return this.valid;
  }
}
