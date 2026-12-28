import net from "node:net";

// Minimal SMTP sink: accepts any message and keeps its raw text.
export function smtpSink() {
  const messages = [];
  const server = net.createServer((socket) => {
    let data = false, buffer = "", body = "";
    socket.write("220 sink\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 2);
        if (data) {
          if (line === ".") { data = false; messages.push(body); body = ""; socket.write("250 ok\r\n"); } else body += line + "\n";
        } else if (/^(EHLO|HELO)/i.test(line)) socket.write("250-sink\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH/i.test(line)) socket.write("235 ok\r\n");
        else if (/^DATA/i.test(line)) { data = true; socket.write("354 go\r\n"); }
        else if (/^QUIT/i.test(line)) { socket.write("221 bye\r\n"); socket.end(); }
        else socket.write("250 ok\r\n");
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, messages, port: server.address().port })));
}

/** The readable text of one message from the sink (nodemailer picks quoted-printable or base64). */
export function mailText(message) {
  const body = message.slice(message.indexOf("\n\n") + 2);
  if (/Content-Transfer-Encoding: base64/i.test(message)) return Buffer.from(body, "base64").toString("utf8");
  const bytes = body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(bytes, "latin1").toString("utf8");
}
