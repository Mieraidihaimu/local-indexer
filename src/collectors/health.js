import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONVERSATION_FORMATS } from './conversations.js';

function checkPath(path) {
  try {
    const directory = statSync(path).isDirectory();
    const mode = directory && process.platform !== 'win32'
      ? constants.R_OK | constants.X_OK
      : constants.R_OK;
    accessSync(path, mode);
    return { path, status: 'available' };
  } catch (error) {
    return { path, status: error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

export function inspectCollector(collector, config) {
  const app = config.apps?.[collector.configKey];
  const enabled = Boolean(app?.enabled);
  const targets = enabled ? collector.inputPaths(app).map(checkPath) : [];
  const issues = [];
  if (enabled && !targets.length) issues.push({ code: 'no_inputs_configured' });
  for (const { path, status } of targets) {
    if (status !== 'available') issues.push({ code: status, path });
  }
  if (enabled && collector.app === 'conversations' && (app.inputs || []).some(
    ({ format, path }) => !CONVERSATION_FORMATS.includes(format) || !path
  )) {
    issues.push({ code: 'invalid_conversation_input' });
  }
  if (enabled && collector.app === 'til' && app.syncRemote && !app.cliConfigPath) {
    issues.push({ code: 'missing_remote_config' });
  }
  return { enabled, targets, issues };
}

export function discoverConversationInputs() {
  const codexRoot = process.env.CODEX_HOME || join(homedir(), '.codex');
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return [
    { format: 'codex', path: join(codexRoot, 'sessions') },
    { format: 'codex', path: join(codexRoot, 'archived_sessions') },
    { format: 'claude-code', path: join(claudeRoot, 'projects') }
  ].filter(({ path }) => checkPath(path).status === 'available');
}

export function discoverAppInputs() {
  const support = join(homedir(), 'Library', 'Application Support');
  return [
    { app: 'audio-capture', configKey: 'apps.audioCapture.recordingsDir', path: join(support, 'Audio Capture', 'Recordings') },
    { app: 'margin-voice', configKey: 'apps.marginVoice.dbPath', path: join(support, 'MarginVoice', 'marginvoice.sqlite') },
    { app: 'typing-pall', configKey: 'apps.typingPall.dbPath', path: join(support, 'TypingPall', 'TypingPall.sqlite') }
  ].filter(({ path }) => checkPath(path).status === 'available');
}
