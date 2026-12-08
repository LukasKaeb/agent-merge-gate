// The glob matcher of the risk classifier. Unlike node's path.matchesGlob,
// `*` and `**` also match names that start with a dot (`src/.x.ts`,
// `.well-known/`), so a dot file cannot slip past a risky glob. Only `**`,
// `*` and `?` are special; braces and the rest are literal.
const cache = new Map();

function toRegExp(glob, flags) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      const atSegmentStart = i === 0 || glob[i - 1] === "/";
      if (atSegmentStart && slashAfter) {
        re += "(?:.*/)?"; // `**/` : zero or more whole segments
        i += 2;
      } else if (atSegmentStart && i + 2 === glob.length) {
        re += ".*"; // trailing `/**` : everything below
        i += 1;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  // `s`: `.` also matches line breaks, which a file name may hold.
  return new RegExp(`^${re}$`, `s${flags}`);
}

export function globMatch(file, glob, { ignoreCase = false } = {}) {
  const key = `${ignoreCase ? "i" : ""}:${glob}`;
  let re = cache.get(key);
  if (!re) cache.set(key, (re = toRegExp(glob, ignoreCase ? "i" : "")));
  return re.test(file);
}
