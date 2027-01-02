// The names by which a request shows that it changes who somebody is, how they sign in, or what they may do.
// This is the one place for them. docs/design.md describes them under "Changes of identity".

/**
 * Whole names of fields, as `normaliseField` leaves them: `is_admin`, `isAdmin` and `Is-Admin` are all `isadmin`.
 * A name that only contains one, such as `rolePlay` or `emailTemplate`, is not among them.
 * `groupId` is left out: most records name the group that they belong to.
 */
const FIELDS = new Set([
  // What somebody signs in with. A change of either can take an account over.
  ...["password", "passwd", "pwd", "newpassword", "newpasswd", "oldpassword", "currentpassword", "confirmpassword", "passwordconfirm", "passwordconfirmation", "password1", "password2", "plainpassword", "userpassword", "passwordhash", "hashedpassword"],
  ...["email", "emailaddress", "newemail", "useremail"],
  // What somebody may do.
  ...["role", "roles", "roleid", "roleids", "rolename", "userrole", "userroles", "accesslevel"],
  ...["admin", "isadmin", "administrator", "isadministrator", "superuser", "issuperuser", "superadmin", "issuperadmin", "isstaff"],
  ...["permission", "permissions", "privilege", "privileges", "authorities"],
  // Whom somebody belongs to.
  ...["group", "groups", "usergroup", "usergroups", "memberof", "membership", "memberships"],
  // The second factor.
  ...["mfasecret", "totpsecret", "otpsecret", "twofactorsecret", "mfaenabled", "totpenabled", "twofactorenabled", "recoverycodes", "backupcodes"],
]);

/** Flags such as `canManage`, `can_invite` and `can-organize`. Not `cancel`, `canvas` or `canonical`. */
const FLAG = /^[Cc]an(?:[A-Z]|[-_][A-Za-z])/;

/** What a sign-in sends: a password, and an address where the name would be. */
const SIGN_IN = new Set(["password", "passwd", "pwd", "email", "emailaddress"]);
const PASSWORD = new Set(["password", "passwd", "pwd"]);

/** Whether a field is one of them. `normalised` is the name as `normaliseField` leaves it. */
export const isIdentityField = (name: string, normalised: string) => FIELDS.has(normalised) || FLAG.test(name);

/** A word where a name begins: after something that is no letter, or with a capital after a small letter. Not inside another word. */
const word = (...words: string[]) => {
  const capital = words.map((w) => w[0]!.toUpperCase() + w.slice(1));
  const upper = words.map((w) => w.toUpperCase());
  return `(?:(?<![A-Za-z])(?:${[...words, ...capital, ...upper].join("|")})|(?<=[a-z0-9])(?:${[...capital, ...upper].join("|")}))(?![a-z])`;
};

const NAMES = [
  // `/users/5/role`, `assignUserRole`, `user.setRole`, `/user-roles`. Not `/recipes/casserole` or `controlExport`.
  word("role", "roles"),
  "(?<![A-Za-z])(?:user|admin|member|group|set|assign|change|update)roles?(?![a-z])",
  // No other word holds these, so they count wherever they are: `/resetpassword`, `changePassword`, `/users/1/permissions`.
  "[Pp][Aa][Ss][Ss][Ww](?:[Oo][Rr])?[Dd]|[Pp]ermission|PERMISSION|[Pp]rivilege|PRIVILEGE",
  // The second factor: `/account/mfa/enable`, `setupTotp`, `/2fa`, `disableTwoFactor`.
  word("mfa", "2fa", "totp", "twofactor", "two-factor", "two_factor", "twoFactor"),
  // A token that signs in without a password: `/users/api-tokens`, `createApiKey`, `/personal_access_tokens`.
  "[Aa][Pp][Ii][-_]?(?:[Tt]oken|[Kk]ey|TOKEN|KEY)|[Pp]ersonal[-_]?[Aa]ccess[-_]?[Tt]oken",
];
/** In a path or in the name of an operation. */
const NAME = new RegExp(NAMES.join("|"));

const PEOPLE = "users?|members?";
/** The names under which an application has the account of whoever asks. What is sent there is one's own, so its fields decide. */
const OWN = "me|self|current|profile|settings|preferences";
/**
 * The accounts themselves: anything below `/admin/users`, and `/users` or `/users/{id}` at the end of a path.
 * The path does not say whose account `/users/7` is, and a PUT usually sends the whole of it, so every write there counts.
 * Not `/users/7/favorites`, which is something that a user has.
 */
const ACCOUNTS = new RegExp(`/admin/(?:${PEOPLE}|accounts?)(?:/|$)|/(?:${PEOPLE})(?:/(?!(?:${OWN})/?$)[^/]+)?/?$`, "i");

const MAKES = "create|add|invite|register|update|edit|modify|set|change|save|patch";
const WHOM = `(?:${PEOPLE}|accounts?)`;
/** `createUser`, `user.update`, `members.invite`. Not `updateUserSettings`. */
const ACCOUNT_CALL = new RegExp(`^(?:.*[-_./:])?(?:(?:${MAKES})[-_.]?${WHOM}|${WHOM}[-_.](?:${MAKES}))$`, "i");

/** What shows that a request changes an identity. */
export interface IdentityChange {
  /** Fields of the body or the address, as they were sent. */
  fields: string[];
  /** Paths and operations. */
  names: string[];
}

/** The paths and operations that name a change of identity. `paths` are the ways a server may read one path. */
export function identityNames(paths: readonly string[], operations: readonly string[]): string[] {
  const path = paths.find((p) => NAME.test(p) || ACCOUNTS.test(p));
  return [...(path === undefined ? [] : [path]), ...operations.filter((o) => NAME.test(o) || ACCOUNT_CALL.test(o))];
}

/** Whether all that makes it one is what a sign-in sends. A new password or a role beside it is more than that. */
export const onlySignsIn = ({ fields, names }: IdentityChange) => {
  const sent = fields.map((f) => f.toLowerCase().replace(/[_\-\s]/g, ""));
  return !names.length && sent.some((f) => PASSWORD.has(f)) && sent.every((f) => SIGN_IN.has(f));
};

export const describeIdentity = ({ fields, names }: IdentityChange) => [...fields.map((f) => `the field ${f}`), ...names].slice(0, 5).join(", ");
