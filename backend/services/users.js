// People who signed in with Google: one record each, in the "users" collection (in memory
// when there is no database). `_id` is the same one-way ID that their reports (reporterId),
// trips (userId), votes (voters) and comments (author "u:<id>") carry.
let collection = null;
const memory = new Map();

async function useDatabase(db) {
  const users = db.collection('users');
  await users.createIndex({ email: 1 });
  await users.createIndex({ lastSignInAt: -1 });
  collection = users;
}

async function recordSignIn({ id, email, name, role }) {
  const now = new Date().toISOString();
  const latest = { email, name, role, lastSignInAt: now };
  if (collection) {
    await collection.updateOne({ _id: id }, { $set: latest, $setOnInsert: { createdAt: now }, $inc: { signIns: 1 } }, { upsert: true });
  } else {
    const old = memory.get(id) || { _id: id, createdAt: now, signIns: 0 };
    memory.set(id, { ...old, ...latest, signIns: old.signIns + 1 });
  }
}

// Last signed in first
async function list(limit, skip) {
  if (collection) return { total: await collection.countDocuments(), users: await collection.find().sort({ lastSignInAt: -1, _id: 1 }).skip(skip).limit(limit).toArray() };
  const all = [...memory.values()].sort((a, b) => b.lastSignInAt.localeCompare(a.lastSignInAt));
  return { total: all.length, users: all.slice(skip, skip + limit) };
}

async function remove(id) {
  if (collection) await collection.deleteOne({ _id: id }); else memory.delete(id);
}

module.exports = { useDatabase, recordSignIn, list, remove };
