/** Where the shell reads from: a Host's address and the session the shell holds for it.
 *
 * The shell talks to one Host at a time, over HTTP, with the Host's own session cookie. Every
 * module that asks the Host something needs the same two things, so they are one shape. */

export interface HostSource {
  /** The Host's address. */
  origin: string;
  /** The session cookie the Host issued to the shell. */
  cookie: string;
}
