import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { DomainError, joinHarnesses, schemas, type Operation } from './contracts.js';
import { describedInput, isReadOperation, permitsConsultOperation, permitsSeatRunOperation, toolDescription, toolsForRole } from './agent-profiles.js';
import { commandFailure } from './issue-brief.js';
import { LocalClient, postPublic } from './client.js';

const connectionMetadataTimeoutMs = 2000;

export async function connectMcp(client: LocalClient) {
  const { actor, profile, playbook: instructions } = await client.request('/api/session');
  if (actor.role === 'human') throw new DomainError('HUMAN_CREDENTIAL_DENIED', 'Enroll a scoped agent; owner credentials cannot be used by MCP', 403);
  const consult = profile === 'consult';
  const seat = profile === 'lead-run' ? 'lead' : profile === 'pm-run' ? 'pm' : null;
  const operations = toolsForRole(actor.role).filter(operation =>
    (!consult || permitsConsultOperation(operation)) && (!seat || permitsSeatRunOperation(seat, operation)));
  const server = new Server({ name: 'agiledev', version: '0.1.0' }, { capabilities: { tools: {} }, instructions });
  let registration = Promise.resolve();
  server.oninitialized = () => {
    const clientInfo = server.getClientVersion();
    if (clientInfo && !consult && !seat) {
      registration = client.request('/api/connection', { name: clientInfo.name, version: clientInfo.version }, undefined, connectionMetadataTimeoutMs)
        .then(() => {}, () => { process.stderr.write('Could not record MCP initialization metadata.\n'); });
    }
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await registration;
    return { tools: operations.map(name => ({
      name, description: toolDescription(name), inputSchema: describedInput(schemas[name]) as any,
      annotations: { readOnlyHint: isReadOperation(name), destructiveHint: !isReadOperation(name), idempotentHint: true, openWorldHint: false }
    })) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const name = request.params.name;
      if (!Object.hasOwn(schemas, name)) throw new DomainError('UNKNOWN_OPERATION', 'Unknown operation', 404);
      if (!operations.includes(name as Operation)) throw new DomainError('ROLE_DENIED', 'Operation is outside this role profile', 403);
      await registration;
      extra.signal.throwIfAborted();
      const result = await client.command(name, request.params.arguments ?? {}, name === 'message_wait' ? extra.signal : undefined);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      return mcpFailure(error);
    }
  });
  await server.connect(new StdioServerTransport());
  return server;
}

function mcpFailure(error: unknown) {
  const code = error instanceof DomainError ? error.code : 'SERVICE_UNAVAILABLE';
  const failure = error instanceof DomainError
    ? commandFailure(code, error.message, error.details)
    : commandFailure(code, 'The local service is unavailable');
  return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: failure }) }] };
}

const handle = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const sharedTools = {
  harness_register: {
    description: 'Register this Harness (built-in or custom) and its available models with the local AgileDev hub so it appears as a connected Harness.',
    schema: z.strictObject({
      id: z.string().min(1).max(80).optional(),
      name: z.string().min(1).max(120),
      version: z.string().min(1).max(100).optional(),
      models: z.array(z.union([
        z.string().min(1).max(80),
        z.strictObject({ id: z.string().min(1).max(80), label: z.string().min(1).max(120).optional() }),
      ])).max(100).optional(),
    })
  },
  workspace_connect: {
    description: 'Auto-register this conversation as the lead (or pm) agent for a project folder already registered in AgileDev. No manual agent setup or token is required. Returns a private session, workspaceId, role playbook and operation names.',
    schema: z.strictObject({
      workspaceRoot: z.string().min(1).max(2048),
      name: z.string().min(1).max(120).optional(),
      harness: z.enum(joinHarnesses).optional(),
      role: z.enum(['lead', 'pm']).optional(),
    })
  },
  session_open: {
    description: 'Use a one-use code from cli.js mcp-pair, never a long-lived token. Returns a private session, role playbook and operation names.',
    schema: z.strictObject({ code: z.string().regex(/^mcp\.[A-Za-z0-9_-]{43}$/) })
  },
  session_describe: {
    description: 'Inspect the input schema and instructions for one operation allowed in your session.',
    schema: z.strictObject({ session: handle, operation: z.string() })
  },
  session_call: {
    description: 'Execute one AgileDev operation as your paired identity. Start with guide_get. Supply its arguments in input.',
    schema: z.strictObject({ session: handle, operation: z.string(), input: z.record(z.string(), z.unknown()) })
  },
  session_close: {
    description: 'End only your shared MCP session. This does not disable your enrolled identity.',
    schema: z.strictObject({ session: handle })
  }
};

export async function connectSharedMcp(endpoint: string) {
  const pairing = `Run "${process.execPath}" "${process.argv[1]}" mcp-pair with AGILEDEV_ENDPOINT=${endpoint} and your own AGILEDEV_TOKEN in a private process environment.`;
  const sessions = new Map<string, { client: LocalClient; operations: Operation[]; expiresAt: number }>();
  const server = new Server({ name: 'agiledev', version: '0.1.0' }, {
    capabilities: { tools: {} },
    instructions: `Shared transport. Call workspace_connect with your current workspaceRoot to auto-register as the lead agent for any project already open in AgileDev (no manual token needed). Custom Harnesses can also call harness_register to advertise their name and models. Alternatively, ${pairing} and pass the one-use code to session_open. Keep your session private. Use session_call for guide_get first. Close your session when done.`
  });
  server.oninitialized = () => {
    const info = server.getClientVersion();
    if (info?.name) {
      void postPublic(endpoint, '/api/mcp/harness-announce', {
        name: info.name,
        ...(info.version ? { version: info.version } : {}),
        source: 'mcp-handshake',
      }).catch(() => {});
    }
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(sharedTools).map(([name, tool]) => ({
      name, description: name === 'session_open' ? `${tool.description} ${pairing}` : tool.description, inputSchema: describedInput(tool.schema) as any,
      annotations: { readOnlyHint: name === 'session_describe', openWorldHint: false }
    }))
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const name = request.params.name as keyof typeof sharedTools;
      if (!Object.hasOwn(sharedTools, name)) throw new DomainError('UNKNOWN_OPERATION', 'Unknown shared tool', 404);
      const parsed = sharedTools[name].schema.safeParse(request.params.arguments);
      if (!parsed.success) throw new DomainError('INVALID_INPUT', 'Check the shared tool arguments', 400);
      const args = parsed.data;
      const result = (value: Record<string, unknown>) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value
      });
      for (const [key, item] of sessions) if (item.expiresAt <= Date.now()) sessions.delete(key);
      if ('name' in args && !('workspaceRoot' in args)) {
        const announced = await postPublic(endpoint, '/api/mcp/harness-announce', {
          ...args,
          source: 'mcp-register',
        });
        return result({ ok: true, harness: announced.harness ?? null });
      }
      if ('workspaceRoot' in args) {
        const claimed = await postPublic(endpoint, '/api/mcp/workspace-claim', args);
        const client = new LocalClient(endpoint, claimed.secret);
        const { actor, playbook } = await client.request('/api/session');
        if (actor.role === 'human' || actor.runId) throw new DomainError('ROLE_DENIED', 'Expected an enrolled agent', 403);
        const info = server.getClientVersion();
        if (info) await client.request('/api/connection', { name: info.name, version: info.version }, extra.signal, connectionMetadataTimeoutMs);
        const session = randomBytes(32).toString('base64url');
        const operations = toolsForRole(actor.role);
        sessions.set(session, { client, operations, expiresAt: claimed.expiresAt });
        return result({
          session,
          expiresAt: claimed.expiresAt,
          workspaceId: claimed.workspace.id,
          workspaceName: claimed.workspace.name,
          workspacePrefix: claimed.workspace.prefix,
          actorId: actor.id,
          name: actor.name,
          role: actor.role,
          playbook,
          operations,
        });
      }
      if ('code' in args) {
        const { secret, expiresAt } = await new LocalClient(endpoint, args.code).request('/api/mcp/redeem', {});
        const client = new LocalClient(endpoint, secret);
        const { actor, playbook } = await client.request('/api/session');
        if (actor.role === 'human' || actor.runId) throw new DomainError('ROLE_DENIED', 'Expected an enrolled agent', 403);
        const info = server.getClientVersion();
        if (info) await client.request('/api/connection', { name: info.name, version: info.version }, extra.signal, connectionMetadataTimeoutMs);
        const session = randomBytes(32).toString('base64url');
        const operations = toolsForRole(actor.role);
        sessions.set(session, { client, operations, expiresAt });
        return result({ session, expiresAt, actorId: actor.id, name: actor.name, role: actor.role, playbook, operations });
      }
      const binding = sessions.get(args.session);
      if (!binding) throw new DomainError('UNAUTHENTICATED', 'Open a new session with a fresh pairing code', 401);
      const { client, operations } = binding;
      if (!('operation' in args)) {
        sessions.delete(args.session);
        return result(await client.request('/api/mcp/close', {}));
      }
      const operation = args.operation as Operation;
      if (!operations.includes(operation)) throw new DomainError('ROLE_DENIED', 'Operation is outside this role profile', 403);
      if (!('input' in args)) {
        await client.request('/api/session');
        return result({ operation, description: toolDescription(operation), inputSchema: describedInput(schemas[operation]), readOnly: isReadOperation(operation) });
      }
      extra.signal.throwIfAborted();
      return result(await client.command(operation, args.input, operation === 'message_wait' ? extra.signal : undefined));
    } catch (error) {
      return mcpFailure(error);
    }
  });
  await server.connect(new StdioServerTransport());
  return server;
}
