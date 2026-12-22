// Comments on hazards. Works on a MongoDB collection, or in memory when there is no database.
const crypto = require('crypto');

const MAX_LENGTH = 300;
const MAX_PER_HAZARD = 200;
const FLAGS_TO_HIDE = 2; // the same as for photos and notes

// The few collection methods used here, for running without MongoDB
function memoryCollection() {
  let rows = [];
  const is = (doc, q) => Object.entries(q).every(([k, v]) => (v && v.$in ? v.$in.includes(doc[k]) : v && v.$gt ? doc[k] > v.$gt : v && v.$ne !== undefined ? doc[k] !== v.$ne : doc[k] === v));
  return {
    find: (q) => ({ toArray: async () => rows.filter(d => is(d, q)).map(d => ({ ...d })) }),
    findOne: async q => rows.find(d => is(d, q)) || null,
    countDocuments: async q => rows.filter(d => is(d, q)).length,
    insertOne: async doc => { rows.push({ ...doc }); },
    updateOne: async (q, { $set = {}, $addToSet = {} }, { upsert } = {}) => {
      let d = rows.find(r => is(r, q));
      if (!d && upsert) rows.push(d = { ...q });
      if (!d) return;
      Object.assign(d, $set);
      for (const [k, v] of Object.entries($addToSet)) d[k] = [...new Set([...(d[k] || []), v])];
    },
    deleteMany: async q => { const n = rows.length; rows = rows.filter(d => !is(d, q)); return { deletedCount: n - rows.length }; }
  };
}

// Plain text on one line. Links and phone numbers are refused: on a public map they are
// either advertising or somebody's private data.
function cleanText(value) {
  const text = String(value ?? '').normalize('NFC').replace(/[<>\p{Cc}\p{Cf}]/gu, c => (c === '\u200c' || c === '\u200d' ? c : ' ')).replace(/\s+/g, ' ').trim();
  if (!text) return { error: 'empty', message: 'Write something first' };
  if ([...text].length > MAX_LENGTH) return { error: 'too_long', message: `Comments can have up to ${MAX_LENGTH} characters` };
  if (/https?:|www\.|\b[a-z0-9-]+\.(com|net|org|xyz|co\.in|ly)\b/i.test(text) || /@\w+\.\w+/.test(text) || /(?:\p{Nd}[\s().-]*){10,}/u.test(text)) {
    return { error: 'no_contact', message: 'Links, e-mail addresses and phone numbers are not allowed' };
  }
  return { text };
}

const hashDevice = id => crypto.createHash('sha256').update(id).digest('hex');
// Who is writing: the signed-in user, or this phone. Device IDs are secret, so only a hash is kept.
function authorOf(req) {
  if (req.user) return `u:${req.user.sub}`;
  const id = (req.body && req.body.deviceId) || req.get('x-device-id');
  return typeof id === 'string' && id.length >= 12 && id.length <= 64 && id !== 'dev-anonymous' ? `d:${hashDevice(id)}` : null;
}

class Comments {
  constructor() {
    this.items = memoryCollection();
    this.blocks = memoryCollection();
  }

  async useDatabase(db) {
    this.items = db.collection('comments');
    this.blocks = db.collection('comment_blocks');
    await this.items.createIndex({ pinId: 1, createdAt: -1 });
    await this.items.createIndex({ author: 1 });
    await this.blocks.createIndex({ by: 1 });
  }

  // What the person asking may see: never who wrote it, only whether it was them
  publicView(c, me, isAdmin) {
    return {
      id: c.id, pinId: c.pinId, text: c.text, createdAt: c.createdAt, mine: c.author === me, official: !!c.official,
      ...(isAdmin ? { flags: (c.flaggers || []).length, hidden: !!c.hidden } : {})
    };
  }

  async list(pinId, me, isAdmin) {
    const blocked = me ? new Set((await this.blocks.find({ by: me }).toArray()).map(b => b.author)) : new Set();
    return (await this.items.find({ pinId }).toArray())
      .filter(c => isAdmin || c.author === me || (!c.hidden && !blocked.has(c.author)))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map(c => this.publicView(c, me, isAdmin));
  }

  async add(pinId, author, text, official) {
    // Sending again after a lost answer must not post twice
    const same = await this.items.findOne({ pinId, author, text });
    if (same) return { comment: same, repeated: true };
    if (await this.items.countDocuments({ pinId }) >= MAX_PER_HAZARD) return { full: true };
    const comment = { id: crypto.randomUUID(), pinId, author, text, official, flaggers: [], hidden: false, reviewed: false, createdAt: new Date().toISOString() };
    await this.items.insertOne(comment);
    return { comment };
  }

  get(id) { return this.items.findOne({ id: String(id) }); }
  remove(id) { return this.items.deleteMany({ id: String(id) }); }
  removeForPin(pinId) { return this.items.deleteMany({ pinId }); }

  async flag(comment, who) {
    if (comment.reviewed) return false; // an admin already checked it
    await this.items.updateOne({ id: comment.id }, { $addToSet: { flaggers: who } });
    const now = await this.get(comment.id);
    const hidden = !!now && now.flaggers.length >= FLAGS_TO_HIDE;
    if (hidden) await this.items.updateOne({ id: comment.id }, { $set: { hidden: true } });
    return hidden;
  }

  keep(id) { return this.items.updateOne({ id: String(id) }, { $set: { flaggers: [], hidden: false, reviewed: true } }); }
  block(by, author) { return this.blocks.updateOne({ by, author }, { $set: { at: new Date().toISOString() } }, { upsert: true }); }

  // Shown on the hazard itself, so lists need no extra lookups
  async totals(pinId) {
    const all = await this.items.find({ pinId }).toArray();
    return { commentCount: all.filter(c => !c.hidden).length, commentFlags: all.filter(c => (c.flaggers || []).length).length };
  }

  since(pinIds, time, me) {
    return this.items.find({ pinId: { $in: pinIds }, createdAt: { $gt: time }, author: { $ne: me } }).toArray().then(list => list.filter(c => !c.hidden));
  }

  // Account deletion: returns the hazards whose totals changed
  async removeAuthor(author) {
    const pins = [...new Set((await this.items.find({ author }).toArray()).map(c => c.pinId))];
    const { deletedCount } = await this.items.deleteMany({ author });
    await this.blocks.deleteMany({ by: author });
    await this.blocks.deleteMany({ author });
    return { pins, deleted: deletedCount };
  }
}

module.exports = { comments: new Comments(), cleanText, authorOf };
