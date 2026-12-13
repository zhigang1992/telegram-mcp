#!/usr/bin/env bun

const USAGE = `telegram-mcp <command>

Commands:
  (none) | stdio     MCP over stdio. Forwards to the running daemon; never opens
                     its own Telegram connection.
  daemon             Run the long-lived service: owns the Telegram session,
                     serves MCP on http://127.0.0.1:<port>/mcp, forwards messages
                     to webhooks.
  login              Interactive Telegram login (creates the session file).
                     Refuses to run while the daemon holds the session.
  help               Show this help.

Options:
  --config <path>    Config file (default: $TELEGRAM_MCP_CONFIG or ~/.telegram-mcp/config.json)
`;

function parseArgs(argv: string[]) {
  let command: string | undefined;
  let config: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') config = argv[++i];
    else if (a.startsWith('--config=')) config = a.slice('--config='.length);
    else if (a === '-h' || a === '--help') command = 'help';
    else if (!command) command = a;
  }
  return { command: command ?? 'stdio', config };
}

async function main() {
  const { command, config } = parseArgs(process.argv.slice(2));
  switch (command) {
    case 'stdio': {
      const { runStdioProxy } = await import('./stdio-proxy.js');
      return runStdioProxy();
    }
    case 'daemon': {
      const { runDaemon } = await import('./daemon.js');
      return runDaemon(config);
    }
    case 'login': {
      const { runLogin } = await import('./login.js');
      return runLogin(config);
    }
    case 'help':
      process.stderr.write(USAGE);
      return;
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
      process.exit(64);
  }
}

main().catch((error) => {
  console.error('telegram-mcp failed:', error);
  process.exit(1);
});
