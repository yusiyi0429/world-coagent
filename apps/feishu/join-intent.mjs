export function resolveMeetingReceipt({ target, attempt, meetingNo, previousId, receipt }) {
  if (!target?.intent || target.attempt !== attempt || receipt.joinIntent !== target.intent) return null;
  if (
    receipt.meetingNo !== meetingNo ||
    receipt.meetingNo !== target.meetingNo ||
    !/^\d{15,22}$/.test(receipt.meetingId ?? '')
  )
    return null;
  if (target.meetingId && target.meetingId !== receipt.meetingId) {
    if (target.replacedMeetingId || previousId !== target.meetingId || receipt.replacesMeetingId !== target.meetingId)
      return null;
    return 'new_instance';
  }
  if (target.meetingId) {
    return !receipt.replacesMeetingId || receipt.replacesMeetingId === target.replacedMeetingId ? 'duplicate' : null;
  }
  if (receipt.replacesMeetingId) return null;
  if (!previousId) return 'first';
  return previousId === receipt.meetingId ? 'reconnect' : 'new_instance';
}

export function observedJoinReceipt({ meetings, meetingNo, joinIntent, endedMeetingId = null }) {
  if (!joinIntent) return null;
  const matches = meetings.filter((meeting) => meeting.no === meetingNo && meeting.id !== endedMeetingId);
  if (matches.length !== 1 || !/^\d{15,22}$/.test(matches[0].id)) return null;
  return {
    meetingNo,
    meetingId: matches[0].id,
    joinIntent,
    ...(endedMeetingId ? { replacesMeetingId: endedMeetingId } : {}),
  };
}
