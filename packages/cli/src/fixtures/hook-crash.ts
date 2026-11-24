// Test fixture: a hook process that fails outside runCli (a throwing timer,
// or an unhandled rejection with argv "reject").

import { installHookGuard } from "../hook/guard.ts";

installHookGuard();
if (process.argv[2] === "reject") {
	void Promise.reject(new TypeError("secret prompt text"));
} else {
	setTimeout(() => {
		throw new RangeError("secret prompt text");
	}, 1);
}
setTimeout(() => {
	process.stdout.write("not reached\n");
}, 5_000);
