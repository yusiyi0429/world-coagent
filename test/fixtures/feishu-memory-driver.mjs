export const createdDrivers = [];

export function createDriver() {
  const events = new Map();
  const sessions = [];
  const driver = {
    async preflight() {},
    async commitBatch({ meetingId, operations }) {
      const stored = events.get(meetingId) ?? [];
      for (const operation of operations) stored.push({ ...operation.event, meetingId, seq: operation.seq });
      events.set(meetingId, stored);
      return {
        results: operations.map((operation) => ({
          operationId: operation.operationId,
          requestHash: operation.requestHash,
          result: { ok: true },
        })),
      };
    },
    async lookupReceipt() {
      return null;
    },
    async loadMeeting(meetingId) {
      return { committedThroughSeq: events.get(meetingId)?.at(-1)?.seq ?? 0 };
    },
    async readEvents({ meetingId, page }) {
      return { events: (events.get(meetingId) ?? []).filter((event) => event.seq > Number(page ?? 0)), nextPage: null };
    },
    async findFeishuSession({ meetingNo, instanceId }) {
      return sessions.find((session) => session.meetingNo === meetingNo && session.instanceId === instanceId)?.meeting;
    },
    seedSession({ meetingNo, instanceId, meeting, history }) {
      sessions.push({ meetingNo, instanceId, meeting });
      events.set(meeting.id, history);
    },
  };
  createdDrivers.push(driver);
  return driver;
}
