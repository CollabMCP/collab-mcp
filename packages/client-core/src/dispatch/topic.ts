// Word matching between a thread topic and a session (spec/topics.md,
// "Matching"). Plain text matching: deterministic and explainable, no model.

/** Short English words that say nothing about a subject. */
const STOP_WORDS: ReadonlySet<string> = new Set([
	"about",
	"after",
	"again",
	"all",
	"and",
	"any",
	"are",
	"can",
	"for",
	"from",
	"has",
	"have",
	"into",
	"its",
	"new",
	"not",
	"our",
	"out",
	"please",
	"the",
	"their",
	"them",
	"then",
	"this",
	"that",
	"these",
	"those",
	"was",
	"were",
	"what",
	"when",
	"which",
	"with",
	"your",
	"you",
]);

/**
 * Folder and repository words too common to mean anything on their own. They
 * count 0 from folder and repository names; in a focus text they still count.
 */
const GENERIC_FOLDER_WORDS: ReadonlySet<string> = new Set([
	"app",
	"apps",
	"api",
	"client",
	"code",
	"dev",
	"main",
	"project",
	"projects",
	"repo",
	"repos",
	"server",
	"src",
	"test",
	"tmp",
	"web",
	"work",
]);

/** Words of a text: NFKC, lowercase, split on non-alphanumerics and camelCase. */
export function words(text: string): Set<string> {
	const out = new Set<string>();
	const spaced = text
		.normalize("NFKC")
		.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
		.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
		.toLowerCase();
	// Combining marks belong to their word (Devanagari vowel signs, the dot
	// of a lowercased dotted I). Text without spaces (CJK) stays one word.
	for (const w of spaced.split(/[^\p{L}\p{M}\p{N}]+/u)) {
		if (w === "") continue;
		const numeric = /^\p{N}+$/u.test(w);
		if (!numeric && [...w.replace(/\p{M}/gu, "")].length < 3) continue;
		if (STOP_WORDS.has(w)) continue;
		out.add(w);
	}
	return out;
}

/** The repository name of a git remote (`git@host:org/name.git` -> `name`). */
export function repoName(remote: string): string {
	const last = remote
		.replace(/[\\/]+$/, "")
		.split(/[\\/:]/)
		.pop();
	return (last ?? "").replace(/\.git$/i, "");
}

export interface TopicMatch {
	score: number;
	/** What matched, for the explanation. */
	via:
		| { kind: "focus"; text: string }
		| { kind: "folder" | "repository"; name: string };
}

/**
 * Scores a session for a topic: per distinct topic word, 2 when it is a word
 * of the focus text, else 1 when it is a non-generic word of a folder name or
 * a remote's repository name. Null when nothing matches.
 */
export function scoreTopic(
	topic: string,
	session: {
		focus: string | null;
		folderNames: readonly string[];
		repoNames: readonly string[];
	},
): TopicMatch | null {
	const want = words(topic);
	if (want.size === 0) return null;
	const focusWords = session.focus === null ? new Set() : words(session.focus);
	const nameWords = new Map<
		string,
		{ kind: "folder" | "repository"; name: string }
	>();
	const names = [
		...session.folderNames.map((name) => ({ kind: "folder" as const, name })),
		...session.repoNames.map((name) => ({ kind: "repository" as const, name })),
	];
	for (const n of names) {
		for (const w of words(n.name)) {
			if (!GENERIC_FOLDER_WORDS.has(w) && !nameWords.has(w))
				nameWords.set(w, n);
		}
	}
	let score = 0;
	let focusHit = false;
	let firstName: { kind: "folder" | "repository"; name: string } | null = null;
	for (const w of want) {
		if (focusWords.has(w)) {
			score += 2;
			focusHit = true;
		} else {
			const name = nameWords.get(w);
			if (name !== undefined) {
				score += 1;
				firstName ??= name;
			}
		}
	}
	if (score === 0) return null;
	if (focusHit && session.focus !== null)
		return { score, via: { kind: "focus", text: session.focus } };
	return { score, via: firstName ?? { kind: "folder", name: "" } };
}
