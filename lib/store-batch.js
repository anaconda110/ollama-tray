// electron-store 的每一次 set 都会把整份 config JSON 序列化并原子写盘
// （conf 的 store setter 直接调用 _write：临时文件 + rename），既没有脏检查也没有合并。
// 刷新周期里原本有 3 次这样的全量写：sessionAnchorMs、weeklyAnchorMs（值没变也写）、
// 以及一个只写不读的 usage 快照（已删除）。
//
// 这里两个原语：
//   writeIfChanged(store, key, value)  值没变就不写
//   writeBatch(store, updates)         只把真正变化的键合并成一次 store.set(object)
// conf 支持 set(object)：对象形式在内存里逐键赋值，循环结束才把 store 交回 setter，
// 因此一次 batch = 一次落盘（见 test/store-batch.test.js 里对真实 conf 的计数验证）。

// 深比较：对象/数组逐层展开，标量用 Object.is（NaN 相等）。
// store 读出来的是 JSON 反序列化后的新对象，所以不能依赖引用相等。
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

// 挑出真正变化的键；undefined 不能落盘（conf 要求用 delete 清值），直接跳过。
function changedEntries(store, updates) {
  const changed = {};
  let count = 0;
  for (const [key, next] of Object.entries(updates || {})) {
    if (next === undefined) continue;
    if (deepEqual(store.get(key), next)) continue;
    changed[key] = next;
    count += 1;
  }
  return { changed, count };
}

// 返回实际写入的键数（0 = 完全没动磁盘）。
function writeBatch(store, updates) {
  const { changed, count } = changedEntries(store, updates);
  if (count === 0) return 0;
  store.set(changed); // 对象形式：一次全量写
  return count;
}

// 单键版本的比较后写；返回是否真的写了。
function writeIfChanged(store, key, value) {
  if (value === undefined) return false;
  if (deepEqual(store.get(key), value)) return false;
  store.set(key, value);
  return true;
}

module.exports = { deepEqual, writeBatch, writeIfChanged };
