import { chunkMarkdown, chunkPlainText } from '../chunker.js';
import { tableExists, withReadonlySqlite } from './sqlite-reader.js';

function toIso(val) {
  if (!val) return null;
  const s = String(val).trim();
  // SQLite DATETIME like "2026-11-25 13:48:01.511" -> ISO
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) {
    return new Date(s.replace(' ', 'T') + 'Z').toISOString();
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

export function collectMarginVoice(appConfig, globalConfig, reportIssue = () => {}) {
  if (!appConfig?.enabled || !appConfig.dbPath) return [];

  const result = withReadonlySqlite(appConfig.dbPath, (db) => {
    const sources = [];
    const hasSessions = tableExists(db, 'thinking_sessions') && tableExists(db, 'voice_takes');
    const hasDocuments = tableExists(db, 'documents');
    if (!hasSessions && !hasDocuments) reportIssue('unexpected_database_schema', appConfig.dbPath);

    // 1. Thinking sessions + voice takes
    if (hasSessions) {
      const sessions = db
        .prepare('SELECT * FROM thinking_sessions ORDER BY createdAt DESC')
        .all();
      const takesStmt = db.prepare(
        'SELECT * FROM voice_takes WHERE sessionId = ? ORDER BY stepIndex ASC, createdAt ASC'
      );

      for (const session of sessions) {
        const takes = takesStmt.all(session.id);
        const chunks = [];

        if (session.intensityPre !== null || session.intensityPost !== null) {
          const shift = `Intensity shift: ${session.intensityPre ?? '?'} -> ${session.intensityPost ?? '?'}`;
          chunks.push({
            heading: `${session.frameworkName} (${session.category})`,
            timestampLabel: null,
            timestampSeconds: null,
            text: `${session.title}\nFramework: ${session.frameworkName} (${session.category})\nStatus: ${session.isCompleted ? 'Completed' : 'In Progress'}\n${shift}`
          });
        }

        for (const take of takes) {
          const transcript = (take.editedTranscript || take.rawTranscript || '').trim();
          if (!transcript) continue;
          const heading = `${take.stepTitle} (${take.roleBadge})`;
          const body = take.promptQuestion
            ? `Prompt: ${take.promptQuestion}\n${transcript}`
            : transcript;
          for (const c of chunkPlainText(body, {
            heading,
            maxChars: globalConfig.chunkSize,
            overlap: globalConfig.chunkOverlap
          })) {
            chunks.push(c);
          }
        }

        if (!chunks.length) continue;

        sources.push({
          sourceId: `margin-voice:session:${session.id}`,
          app: 'margin-voice',
          kind: 'thinking_session',
          path: appConfig.dbPath,
          title: `${session.frameworkName}: ${session.title}`,
          url: null,
          tags: [
            'margin-voice',
            session.category,
            session.frameworkId,
            session.isCompleted ? 'completed' : 'in-progress'
          ].filter(Boolean),
          metadata: {
            frameworkId: session.frameworkId,
            frameworkName: session.frameworkName,
            category: session.category,
            intensityPre: session.intensityPre,
            intensityPost: session.intensityPost,
            isCompleted: Boolean(session.isCompleted),
            takeCount: takes.length
          },
          createdAt: toIso(session.createdAt),
          updatedAt: toIso(session.updatedAt || session.completedAt || session.createdAt),
          chunks
        });
      }
    }

    // 2. Documents + anchored voice margin notes
    if (hasDocuments) {
      const docs = db.prepare('SELECT * FROM documents ORDER BY updatedAt DESC').all();
      const notesStmt = tableExists(db, 'notes') && tableExists(db, 'anchors')
        ? db.prepare(`
            SELECT n.*, a.blockIndex, a.blockKind, a.headingPath, a.pageNumber, a.excerpt
            FROM notes n
            JOIN anchors a ON a.id = n.anchorId
            WHERE n.documentId = ?
            ORDER BY a.blockIndex ASC, n.createdAt ASC
          `)
        : null;

      for (const doc of docs) {
        const chunks = [];
        if (doc.rawContent?.trim()) {
          const isMd = doc.sourceKind === 'markdown' || (doc.filePath || '').endsWith('.md');
          const docChunks = isMd
            ? chunkMarkdown(doc.rawContent, {
                defaultHeading: doc.title,
                maxChars: globalConfig.chunkSize,
                overlap: globalConfig.chunkOverlap
              })
            : chunkPlainText(doc.rawContent, {
                heading: doc.title,
                maxChars: globalConfig.chunkSize,
                overlap: globalConfig.chunkOverlap
              });
          chunks.push(...docChunks);
        }

        const notes = notesStmt ? notesStmt.all(doc.id) : [];
        for (const note of notes) {
          const transcript = (note.transcript || '').trim();
          if (!transcript) continue;
          const loc = [
            note.headingPath || null,
            note.pageNumber ? `p.${note.pageNumber}` : null
          ].filter(Boolean).join(' · ');
          const heading = loc ? `Margin note (${loc})` : 'Margin note';
          const text = note.excerpt?.trim()
            ? `Anchor excerpt: "${note.excerpt.trim()}"\nVoice note: ${transcript}`
            : transcript;
          for (const c of chunkPlainText(text, {
            heading,
            maxChars: globalConfig.chunkSize,
            overlap: globalConfig.chunkOverlap
          })) {
            chunks.push(c);
          }
        }

        if (!chunks.length) continue;

        sources.push({
          sourceId: `margin-voice:doc:${doc.id}`,
          app: 'margin-voice',
          kind: 'margin_document',
          path: doc.filePath || appConfig.dbPath,
          title: doc.title,
          url: null,
          tags: ['margin-voice', 'document', doc.sourceKind].filter(Boolean),
          metadata: {
            sourceKind: doc.sourceKind,
            noteCount: notes.length
          },
          createdAt: toIso(doc.createdAt),
          updatedAt: toIso(doc.updatedAt || doc.createdAt),
          chunks
        });
      }
    }

    return sources;
  });

  return result || [];
}
