// An MCP server over standard input and output that runs outside the container, behind a socket.
import { connect } from "node:net";

const socket = connect(process.argv[2]);
socket.on("error", (err) => {
  console.error(`connect: ${err.message}`);
  process.exit(1);
});
socket.on("close", () => process.exit(0));
process.stdin.pipe(socket).pipe(process.stdout);
