#!/usr/bin/node
// Git calls this executable with get/store/erase; only an exact get can read a PAT.
if (process.argv[2] === "get") {
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 8192) process.exit(1);
  }
  const wanted = new URL(process.env.AUTOWORKER_GIT_REMOTE);
  const fields = new Map(input.trimEnd().split("\n").map(line => {
    const equals = line.indexOf("=");
    return [line.slice(0, equals), line.slice(equals + 1)];
  }));
  if (fields.get("protocol") === "https" && fields.get("host") === wanted.host &&
      fields.get("path") === wanted.pathname.slice(1)) {
    process.stdout.write(`username=${process.env.AUTOWORKER_GIT_USERNAME}\npassword=${process.env.AUTOWORKER_GIT_PASSWORD}\n\n`);
  }
}
