// Applications with one address for many pages and operations, such as index.php?action=orders.

/** Parameters that choose what such an application does. */
const CHOOSES = /^(page|action|act|route|module|controller|view|do|op|option|task|section|tab|mode|cmd|method|r|m|c|a|p)$/i;

/** Whether a parameter chooses, and is not one that counts pages or holds a text. */
export const chooses = (name: string, value = "x") => CHOOSES.test(name) && /^[A-Za-z][\w./-]*$/.test(value);

/** What an address or a form chooses, as `name=value`. */
export const chosenIn = (params: Iterable<[string, string]>): string[] => [...new Set([...params].filter(([n, v]) => chooses(n, v)).map(([n, v]) => `${n}=${v}`))].sort();

/** What the address of a lead chooses. */
export const chosenBy = (url: string): string[] => chosenIn(new URLSearchParams(/\?([^#]*)/.exec(url)?.[1] ?? ""));

export const withChosen = (url: string, chosen: readonly string[]) => (chosen.length ? `${url}?${chosen.join("&")}` : url);
