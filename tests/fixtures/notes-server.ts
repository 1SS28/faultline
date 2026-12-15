// a tiny mcp server for the proxy tests: one write that repeats on a retry, one that doesn't, and two reads
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export function notesServer(instructions = 'Keeps short notes.') {
  const notes: Array<{ id: string; title: string }> = [];
  const byKey = new Map<string, string>();
  // a counter, so an id isn't reused after a delete
  let created = 0;
  const server = new Server({ name: 'notes', version: '1.0.0' }, { capabilities: { tools: {} }, instructions });
  const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) }] });
  const title = { type: 'string', description: 'What the note says' };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: 'create_note', description: 'Create a note.', inputSchema: { type: 'object' as const, properties: { title }, required: ['title'] } },
    { name: 'create_note_once', description: 'Create a note. Calls with the same key create it once.',
      inputSchema: { type: 'object' as const, properties: { title, key: { type: 'string' } }, required: ['title', 'key'] } },
    { name: 'list_notes', description: 'List every note.', inputSchema: { type: 'object' as const, properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'search_notes', description: 'Find the notes whose title contains the text.',
      inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true } },
    { name: 'delete_note', description: 'Delete a note by its id.', inputSchema: { type: 'object' as const, properties: { id: { type: 'string' } }, required: ['id'] } },
  ] }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const { name, arguments: args = {} } = request.params;
    if (name === 'list_notes') return text(notes);
    if (name === 'search_notes') {
      const { query } = args;
      if (typeof query !== 'string') return { ...text('A search needs a query'), isError: true };
      return text(notes.filter(note => note.title.includes(query)));
    }
    if (name === 'delete_note') {
      const at = notes.findIndex(note => note.id === args.id);
      if (at === -1) return { ...text(`No note with id ${String(args.id)}`), isError: true };
      notes.splice(at, 1);
      return text('Deleted');
    }
    if (name !== 'create_note' && name !== 'create_note_once') throw new Error(`Unknown tool: ${name}`);
    if (typeof args.title !== 'string' || !args.title) return { ...text('A note needs a title'), isError: true };
    const key = name === 'create_note_once' ? String(args.key ?? '') : '';
    const earlier = notes.find(note => key && note.id === byKey.get(key));
    if (earlier) return text(earlier);
    const note = { id: `note_${++created}`, title: args.title };
    notes.push(note);
    if (key) byKey.set(key, note.id);
    return text(note);
  });
  return { server, notes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // NOTES_STARTED_FILE: where to write down what it was started with, for tests of what a command hands a server
  if (process.env.NOTES_STARTED_FILE) writeFileSync(process.env.NOTES_STARTED_FILE, JSON.stringify({ env: Object.keys(process.env), cwd: process.cwd() }));
  // NOTES_INSTRUCTIONS swaps the server's guidance, to see what a model does with other wording
  await notesServer(process.env.NOTES_INSTRUCTIONS).server.connect(new StdioServerTransport());
}
