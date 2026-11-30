import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, chmodSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

export class MeetingStore {
  constructor(path = ':memory:', {clock = Date.now} = {}) {
    this.clock = clock;
    if (path !== ':memory:') mkdirSync(dirname(path), {recursive:true, mode:0o700});
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, meeting_url TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        meeting_id TEXT NOT NULL REFERENCES meetings(id), type TEXT NOT NULL,
        at INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS meeting_events ON events(meeting_id,seq);`);
  }
  create({title = '测试会议', meetingUrl = ''} = {}) {
    title = String(title).trim().slice(0,120) || '测试会议';
    if (meetingUrl && !/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meetingUrl)) {
      throw new Error('请填写 Google Meet 会议链接');
    }
    const meeting = {id:randomUUID(), title, meetingUrl, createdAt:this.clock()};
    this.db.prepare('INSERT INTO meetings VALUES (?,?,?,?)')
      .run(meeting.id, title, meetingUrl, meeting.createdAt);
    this.append(meeting.id, 'meeting.created', {title,meetingUrl});
    return meeting;
  }
  list() {
    return this.db.prepare('SELECT id,title,meeting_url AS meetingUrl,created_at AS createdAt FROM meetings ORDER BY created_at DESC').all();
  }
  require(id) {
    const meeting = this.db.prepare('SELECT id,title,meeting_url AS meetingUrl,created_at AS createdAt FROM meetings WHERE id=?').get(id);
    if (!meeting) throw new Error('会议不存在');
    return meeting;
  }
  append(meetingId,type,payload) {
    this.require(meetingId);
    const event = {id:randomUUID(), meetingId, type, at:this.clock(), payload};
    const result = this.db.prepare('INSERT INTO events(id,meeting_id,type,at,payload) VALUES (?,?,?,?,?)')
      .run(event.id,meetingId,type,event.at,JSON.stringify(payload));
    return {...event,seq:Number(result.lastInsertRowid)};
  }
  events(meetingId) {
    this.require(meetingId);
    return this.db.prepare('SELECT * FROM events WHERE meeting_id=? ORDER BY seq').all(meetingId)
      .map(row=>({seq:row.seq,id:row.id,meetingId:row.meeting_id,type:row.type,at:row.at,payload:JSON.parse(row.payload)}));
  }
  close() { this.db.close(); }
}
