import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';

export interface Symbol {
  name: string;
  type: 'function' | 'class' | 'variable' | 'type' | 'interface' | 'export';
  filePath: string;
  line: number;
  endLine: number;
  code: string;
  signature?: string;
  docComment?: string;
}

export interface FileIndex {
  path: string;
  symbols: Symbol[];
  imports: string[];
  exports: string[];
  size: number;
  lines: number;
  language: string;
  content?: string;
}

interface CacheMetadata {
  version: string;
  rootPath: string;
  indexedAt: number;
  fileCount: number;
  symbolCount: number;
}

interface FileCacheEntry {
  mtime: number;
  fileIndex: FileIndex;
}

interface CacheData {
  version: string;
  metadata: CacheMetadata;
  files: Record<string, FileCacheEntry>;
  symbolMap: Record<string, Symbol[]>;
}

export class RepositoryIndexer {
  private index: Map<string, FileIndex> = new Map();
  private symbolMap: Map<string, Symbol[]> = new Map();
  private mtimeMap: Map<string, number> = new Map();
  private rootPath: string = '';
  private ignorePatterns: string[] = [];
  private ignoreSet: Set<string> = new Set();
  private static readonly CACHE_VERSION = '2.0.0';
  private static readonly CACHE_DIR = '.mcp-cache';
  private static readonly MAX_FILE_SIZE = 512 * 1024;
  private static readonly PARALLEL_BATCH = 50;

  private static readonly EXTENSION_MAP: Record<string, string> = {
    '.ts': 'typescript', '.tsx': 'typescript',
    '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.py': 'python',
    '.go': 'go',
    '.rs': 'rust',
    '.java': 'java',
    '.c': 'c', '.h': 'c',
    '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hxx': 'cpp',
    '.cs': 'csharp',
    '.lua': 'lua', '.luau': 'lua',
    '.rb': 'ruby',
    '.php': 'php',
    '.swift': 'swift',
    '.kt': 'kotlin', '.kts': 'kotlin',
    '.scala': 'scala',
    '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
    '.sql': 'sql',
    '.dart': 'dart',
    '.r': 'r', '.R': 'r',
    '.ex': 'elixir', '.exs': 'elixir',
    '.hs': 'haskell',
    '.vue': 'vue',
    '.svelte': 'svelte',
  };

  private indexedCount = 0;
  private skippedLargeCount = 0;
  private skippedUnsupportedCount = 0;
  private languageCounts: Map<string, number> = new Map();

  constructor() {}

  async indexRepository(rootPath: string, forceReindex = false): Promise<void> {
    this.rootPath = rootPath;

    if (!forceReindex) {
      const loaded = await this.loadFromCache(rootPath);
      if (loaded) {
        console.error(`Loaded from cache: ${this.index.size} files, ${this.getTotalSymbols()} symbols`);
        return;
      }
    }

    this.index.clear();
    this.symbolMap.clear();
    this.mtimeMap.clear();
    this.languageCounts.clear();
    this.indexedCount = 0;
    this.skippedLargeCount = 0;
    this.skippedUnsupportedCount = 0;

    await this.loadIgnorePatterns();

    console.error(`Starting indexing of ${rootPath} ...`);
    await this.indexDirectory(rootPath);

    // Rebuild symbol map
    this.rebuildSymbolMap();

    const langSummary = Array.from(this.languageCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([lang, count]) => `${lang}:${count}`)
      .join(', ');

    console.error(
      `Indexed ${this.index.size} files, ${this.getTotalSymbols()} symbols` +
      ` [${langSummary}]` +
      ` (skipped: ${this.skippedLargeCount} too large, ${this.skippedUnsupportedCount} unsupported)`
    );

    await this.saveToCache(rootPath);
  }

  private async loadIgnorePatterns(): Promise<void> {
    this.ignorePatterns = [
      // Node / JS
      'node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt',
      'out', '.cache', '*.min.js', '*.map', 'package-lock.json',
      'yarn.lock', 'pnpm-lock.yaml',
      // VCS
      '.git',
      // .NET / C#
      'bin', 'obj', '.vs', 'packages', 'TestResults', 'publish',
      'artifacts', '.nuget', '*.designer.cs', '*.g.cs', '*.g.i.cs',
      // Python
      '__pycache__', '.venv', 'venv', '*.pyc', '.pytest_cache', '.mypy_cache',
      // Java / Maven / Gradle
      'target', '.gradle', '.mvn',
      // Ruby
      '.bundle', 'vendor/bundle',
      // Go
      'vendor',
      // Rust
      'target',
      // PHP
      'vendor',
      // Misc
      '.idea', '.vscode', '*.lock', 'Pods', '.dart_tool', '.pub-cache',
    ];

    const gitignorePath = path.join(this.rootPath, '.gitignore');
    try {
      const gitignore = await fs.readFile(gitignorePath, 'utf-8');
      const lines = gitignore
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'));
      this.ignorePatterns.push(...lines);
    } catch { /* no .gitignore */ }

    // Pre-build a set for fast exact/directory matching
    this.ignoreSet = new Set(this.ignorePatterns.filter(p => !p.includes('*')));
  }

  private shouldIgnore(relativePath: string): boolean {
    const parts = relativePath.split(path.sep);
    const base = path.basename(relativePath);

    // Fast set lookup for exact and directory matches
    if (this.ignoreSet.has(base) || this.ignoreSet.has(relativePath)) return true;
    for (const part of parts) {
      if (this.ignoreSet.has(part)) return true;
    }

    // Wildcard patterns
    for (const pattern of this.ignorePatterns) {
      if (!pattern.includes('*')) continue;
      const regexStr = pattern.replace(/\./g, '\\.').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
      try {
        const regex = new RegExp(`^${regexStr}$`);
        if (regex.test(relativePath) || regex.test(base)) return true;
      } catch { /* invalid regex */ }
    }

    if (relativePath.endsWith('/') && relativePath.startsWith(relativePath)) return false;
    return false;
  }

  private async indexDirectory(dirPath: string): Promise<void> {
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      const subDirs: string[] = [];
      const files: string[] = [];

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        const relativePath = path.relative(this.rootPath, fullPath);
        if (this.shouldIgnore(relativePath)) continue;
        if (entry.isDirectory()) subDirs.push(fullPath);
        else if (entry.isFile()) files.push(fullPath);
      }

      // Recurse into subdirectories in parallel
      await Promise.all(subDirs.map(d => this.indexDirectory(d)));

      // Index files in batches
      for (let i = 0; i < files.length; i += RepositoryIndexer.PARALLEL_BATCH) {
        const batch = files.slice(i, i + RepositoryIndexer.PARALLEL_BATCH);
        await Promise.all(batch.map(f => this.indexFile(f)));
        this.indexedCount += batch.length;
        if (this.indexedCount % 200 === 0) {
          console.error(`  ... ${this.indexedCount} files indexed`);
        }
      }
    } catch (error) {
      console.error(`Error indexing directory ${dirPath}:`, error);
    }
  }

  private async indexFile(filePath: string): Promise<void> {
    const ext = path.extname(filePath).toLowerCase();
    const language = RepositoryIndexer.EXTENSION_MAP[ext] || RepositoryIndexer.EXTENSION_MAP[path.extname(filePath)];

    if (!language) {
      this.skippedUnsupportedCount++;
      return;
    }

    try {
      const stats = await fs.stat(filePath);
      if (stats.size > RepositoryIndexer.MAX_FILE_SIZE) {
        this.skippedLargeCount++;
        return;
      }

      const content = await fs.readFile(filePath, 'utf-8');
      const lines = content.split('\n');
      const relativePath = path.relative(this.rootPath, filePath);

      const fileIndex: FileIndex = {
        path: relativePath,
        symbols: [],
        imports: [],
        exports: [],
        size: stats.size,
        lines: lines.length,
        language,
        content,
      };

      this.dispatchParser(language, content, lines, fileIndex);

      this.index.set(relativePath, fileIndex);
      this.mtimeMap.set(relativePath, stats.mtimeMs);
      this.languageCounts.set(language, (this.languageCounts.get(language) || 0) + 1);
    } catch (error) {
      console.error(`Error indexing ${filePath}:`, error);
    }
  }

  private dispatchParser(language: string, content: string, lines: string[], fileIndex: FileIndex): void {
    switch (language) {
      case 'typescript':
      case 'javascript':
        this.parseJavaScriptTypeScript(content, lines, fileIndex);
        break;
      case 'python':    this.parsePython(content, lines, fileIndex); break;
      case 'go':        this.parseGo(content, lines, fileIndex); break;
      case 'rust':      this.parseRust(content, lines, fileIndex); break;
      case 'java':      this.parseJava(content, lines, fileIndex); break;
      case 'c':
      case 'cpp':       this.parseCpp(content, lines, fileIndex); break;
      case 'csharp':    this.parseCSharp(content, lines, fileIndex); break;
      case 'lua':       this.parseLua(content, lines, fileIndex); break;
      case 'ruby':      this.parseRuby(content, lines, fileIndex); break;
      case 'php':       this.parsePHP(content, lines, fileIndex); break;
      case 'swift':     this.parseSwift(content, lines, fileIndex); break;
      case 'kotlin':    this.parseKotlin(content, lines, fileIndex); break;
      case 'scala':     this.parseScala(content, lines, fileIndex); break;
      case 'shell':     this.parseShell(content, lines, fileIndex); break;
      case 'sql':       this.parseSQL(content, lines, fileIndex); break;
      case 'dart':      this.parseDart(content, lines, fileIndex); break;
      case 'r':         this.parseR(content, lines, fileIndex); break;
      case 'elixir':    this.parseElixir(content, lines, fileIndex); break;
      case 'haskell':   this.parseHaskell(content, lines, fileIndex); break;
      case 'vue':
      case 'svelte':    this.parseVue(content, lines, fileIndex); break;
    }
  }

  // ─── JavaScript / TypeScript ────────────────────────────────────────────────

  private parseJavaScriptTypeScript(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /import\s+(?:{[^}]+}|[\w*]+)?\s*(?:,\s*{[^}]+})?\s*from\s+['"]([^'"]+)['"]/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const exportRegex = /export\s+(?:default\s+)?(?:const|let|var|function|class|interface|type|enum)\s+([\w]+)/g;
    while ((match = exportRegex.exec(content)) !== null) fileIndex.exports.push(match[1]);

    this.parseFunctions(content, lines, fileIndex);
    this.parseClasses(content, lines, fileIndex);
    this.parseTypesInterfaces(content, lines, fileIndex);
    this.parseVariables(content, lines, fileIndex);
  }

  private extractJSDocComment(lines: string[], startLine: number): string | undefined {
    let i = startLine - 2; // line before the symbol (0-indexed)
    // Skip blank lines
    while (i >= 0 && lines[i].trim() === '') i--;
    if (i < 0 || !lines[i].trim().endsWith('*/')) return undefined;
    const endIdx = i;
    while (i >= 0 && !lines[i].trim().startsWith('/**')) i--;
    if (i < 0) return undefined;
    return lines.slice(i, endIdx + 1).map(l => l.trim()).join('\n');
  }

  private parseFunctions(content: string, lines: string[], fileIndex: FileIndex): void {
    const functionRegex = /(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)\s*(?:<[^>]*>)?\s*\([^)]*\)/g;
    let match;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractJSDocComment(lines, line),
      });
    }

    const arrowRegex = /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::\s*[^=]+)?\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w]+)\s*=>/g;
    while ((match = arrowRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findStatementEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractJSDocComment(lines, line),
      });
    }
  }

  private parseClasses(content: string, lines: string[], fileIndex: FileIndex): void {
    const classRegex = /(?:export\s+)?(?:abstract\s+)?class\s+(\w+)(?:<[^>]*>)?(?:\s+extends\s+[\w<>, ]+)?(?:\s+implements\s+[\w<>, ]+)?/g;
    let match;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractJSDocComment(lines, line),
      });
    }
  }

  private parseTypesInterfaces(content: string, lines: string[], fileIndex: FileIndex): void {
    const interfaceRegex = /(?:export\s+)?interface\s+(\w+)(?:<[^>]*>)?/g;
    let match;
    while ((match = interfaceRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'interface', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractJSDocComment(lines, line),
      });
    }

    const typeRegex = /(?:export\s+)?type\s+(\w+)(?:<[^>]*>)?\s*=/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findStatementEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const enumRegex = /(?:export\s+)?(?:const\s+)?enum\s+(\w+)/g;
    while ((match = enumRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  private parseVariables(content: string, lines: string[], fileIndex: FileIndex): void {
    const varRegex = /export\s+(?:const|let|var)\s+(\w+)/g;
    let match;
    while ((match = varRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findStatementEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'variable', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  // ─── Python ─────────────────────────────────────────────────────────────────

  private parsePython(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^(?:from\s+[\w.]+\s+)?import\s+(.+)$/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1].trim());

    const extractDocstring = (lineIdx: number): string | undefined => {
      const next = lines[lineIdx]?.trim();
      if (next?.startsWith('"""') || next?.startsWith("'''")) {
        const quote = next.startsWith('"""') ? '"""' : "'''";
        if (next.endsWith(quote) && next.length > 6) return next.slice(3, -3);
        const parts = [next.slice(3)];
        for (let i = lineIdx + 1; i < Math.min(lineIdx + 20, lines.length); i++) {
          if (lines[i].includes(quote)) { parts.push(lines[i].split(quote)[0]); break; }
          parts.push(lines[i].trim());
        }
        return parts.join(' ').trim();
      }
      return undefined;
    };

    const functionRegex = /^(?:async\s+)?def\s+(\w+)\s*\([^)]*\)(?:\s*->[^:]+)?:/gm;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findPythonBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: extractDocstring(line), // line after def
      });
    }

    const classRegex = /^class\s+(\w+)(?:\([^)]*\))?:/gm;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findPythonBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  // ─── Go ─────────────────────────────────────────────────────────────────────

  private parseGo(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /import\s+(?:"([^"]+)"|[(]([^)]+)[)])/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push((match[1] || match[2]).trim());

    const functionRegex = /func\s+(?:\([^)]+\)\s+)?(\w+)\s*(?:\[[^\]]*\])?\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractLineCommentBlock(lines, line - 2),
      });
    }

    const typeRegex = /type\s+(\w+)\s+(?:struct|interface)/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  // ─── Rust ────────────────────────────────────────────────────────────────────

  private parseRust(content: string, lines: string[], fileIndex: FileIndex): void {
    const useRegex = /use\s+([^;]+);/g;
    let match;
    while ((match = useRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const extractDocComments = (lineIdx: number): string | undefined => {
      const docs: string[] = [];
      let i = lineIdx - 1;
      while (i >= 0 && (lines[i].trim().startsWith('///') || lines[i].trim().startsWith('//!'))) {
        docs.unshift(lines[i].trim().replace(/^\/\/[/!]\s?/, ''));
        i--;
      }
      return docs.length > 0 ? docs.join('\n') : undefined;
    };

    const functionRegex = /(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+(\w+)(?:<[^>]*>)?\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: extractDocComments(line - 1),
      });
    }

    const structRegex = /(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+(\w+)(?:<[^>]*>)?/g;
    while ((match = structRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'trait' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: extractDocComments(line - 1),
      });
    }

    const implRegex = /impl(?:<[^>]*>)?\s+(?:[\w:]+\s+for\s+)?(\w+)/g;
    while ((match = implRegex.exec(content)) !== null) fileIndex.exports.push(match[1]);
  }

  // ─── Java ────────────────────────────────────────────────────────────────────

  private parseJava(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /import\s+(?:static\s+)?([^;]+);/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const packageRegex = /package\s+([^;]+);/g;
    while ((match = packageRegex.exec(content)) !== null) fileIndex.exports.push(match[1]);

    const SKIP = new Set(['if', 'while', 'for', 'switch', 'catch', 'synchronized', 'new']);
    const methodRegex = /(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:synchronized\s+)?(?:abstract\s+)?(?:default\s+)?(?:<[^>]+>\s+)?[\w<>[\]]+\s+(\w+)\s*\([^)]*\)(?:\s+throws\s+[^{;]+)?/g;
    while ((match = methodRegex.exec(content)) !== null) {
      if (SKIP.has(match[1])) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractJavadoc(lines, line - 2),
      });
    }

    const classRegex = /(?:public|private|protected)?\s*(?:abstract\s+|final\s+)?(class|interface|enum|@interface)\s+(\w+)(?:<[^>]+>)?(?:\s+extends\s+[\w<>,\s]+)?(?:\s+implements\s+[\w<>,\s]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'interface' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  private extractJavadoc(lines: string[], endLineIdx: number): string | undefined {
    let i = endLineIdx;
    while (i >= 0 && lines[i].trim() === '') i--;
    if (i < 0 || !lines[i].trim().endsWith('*/')) return undefined;
    const end = i;
    while (i >= 0 && !lines[i].trim().startsWith('/**')) i--;
    if (i < 0) return undefined;
    return lines.slice(i, end + 1).map(l => l.trim().replace(/^[/*]+\s?/, '')).join(' ').trim();
  }

  // ─── C / C++ ─────────────────────────────────────────────────────────────────

  private parseCpp(content: string, lines: string[], fileIndex: FileIndex): void {
    const includeRegex = /#include\s+[<"]([^>"]+)[>"]/g;
    let match;
    while ((match = includeRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const SKIP = new Set(['if', 'while', 'for', 'switch', 'catch']);
    const functionRegex = /(?:^|\n)\s*(?:static\s+|inline\s+|virtual\s+|explicit\s+|extern\s+)*(?:[\w:]+(?:<[^>]+>)?(?:\s*\*+\s*|\s+))(\w+)\s*\([^)]*\)\s*(?:const\s+)?(?:override\s+)?(?:noexcept\s+)?(?:->[\w:<>*& ]+\s*)?[{;]/gm;
    while ((match = functionRegex.exec(content)) !== null) {
      const name = match[1];
      if (SKIP.has(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0].trim(),
      });
    }

    const classRegex = /(?:class|struct)\s+(?:__declspec\([^)]+\)\s+)?(\w+)(?:\s*:\s*(?:public|private|protected)\s+[\w:,\s]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const namespaceRegex = /namespace\s+(\w+)/g;
    while ((match = namespaceRegex.exec(content)) !== null) fileIndex.exports.push(match[1]);
  }

  // ─── C# ──────────────────────────────────────────────────────────────────────

  private parseCSharp(content: string, lines: string[], fileIndex: FileIndex): void {
    const usingRegex = /using\s+(?:static\s+)?([^;]+);/g;
    let match;
    while ((match = usingRegex.exec(content)) !== null) fileIndex.imports.push(match[1].trim());

    const namespaceRegex = /namespace\s+([\w.]+)/g;
    while ((match = namespaceRegex.exec(content)) !== null) fileIndex.exports.push(match[1]);

    const methodRegex = /(?:public|private|protected|internal)?\s*(?:static\s+)?(?:async\s+)?(?:virtual\s+)?(?:override\s+)?(?:abstract\s+)?(?:sealed\s+)?[\w<>[\]?]+\s+(\w+)\s*\([^)]*\)\s*(?:where\s+[^{]+)?[{;]/g;
    while ((match = methodRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0].replace(/\s*[{;]$/, ''),
        docComment: this.extractXmlDocComment(lines, line - 2),
      });
    }

    const classRegex = /(?:public|private|internal|protected)?\s*(?:abstract\s+|sealed\s+|static\s+|partial\s+)*(class|interface|struct|record|enum)\s+(\w+)(?:<[^>]+>)?(?:\s*:\s*[^{]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'interface' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const propertyRegex = /(?:public|private|protected|internal)\s+(?:static\s+)?(?:virtual\s+)?[\w<>[\]?]+\s+(\w+)\s*\{\s*(?:get|set)/g;
    while ((match = propertyRegex.exec(content)) !== null) {
      fileIndex.symbols.push({
        name: match[1], type: 'variable', filePath: fileIndex.path,
        line: this.getLineNumber(content, match.index),
        endLine: this.getLineNumber(content, match.index),
        code: match[0], signature: match[0],
      });
    }
  }

  private extractXmlDocComment(lines: string[], endLineIdx: number): string | undefined {
    let i = endLineIdx;
    while (i >= 0 && lines[i]?.trim() === '') i--;
    if (i < 0) return undefined;
    const docs: string[] = [];
    while (i >= 0 && lines[i]?.trim().startsWith('///')) {
      docs.unshift(lines[i].trim().replace(/^\/\/\/\s?/, ''));
      i--;
    }
    return docs.length > 0 ? docs.join('\n') : undefined;
  }

  // ─── Lua ─────────────────────────────────────────────────────────────────────

  private parseLua(content: string, lines: string[], fileIndex: FileIndex): void {
    const requireRegex = /(?:local\s+\w+\s*=\s*)?require\s*\(?\s*["']([^"']+)["']\s*\)?/g;
    let match;
    while ((match = requireRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const functionRegex = /(?:local\s+)?function\s+([:\w.]+)\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findLuaBlockEnd(lines, line);
      const name = match[1].split(/[.:]/).pop() || match[1];
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const typeRegex = /(?:export\s+)?type\s+(\w+)\s*=/g;
    while ((match = typeRegex.exec(content)) !== null) {
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line: this.getLineNumber(content, match.index),
        endLine: this.getLineNumber(content, match.index),
        code: lines[this.getLineNumber(content, match.index) - 1],
        signature: match[0],
      });
    }
  }

  // ─── Ruby ────────────────────────────────────────────────────────────────────

  private parseRuby(content: string, lines: string[], fileIndex: FileIndex): void {
    const requireRegex = /require(?:_relative)?\s+['"]([^'"]+)['"]/g;
    let match;
    while ((match = requireRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const getHashDocComment = (lineIdx: number): string | undefined => {
      const comments: string[] = [];
      let i = lineIdx - 2; // before the def line (1-indexed → 0-indexed)
      while (i >= 0 && lines[i].trim().startsWith('#')) {
        comments.unshift(lines[i].trim().replace(/^#\s*/, ''));
        i--;
      }
      return comments.length > 0 ? comments.join('\n') : undefined;
    };

    const methodRegex = /^(\s*)def\s+(self\.)?(\w+[\?!]?)(?:\s*(?:\([^)]*\)|[^#\n]*))?/gm;
    while ((match = methodRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findRubyBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[3], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0].trim(),
        docComment: getHashDocComment(line),
      });
    }

    const classRegex = /^(?:class|module)\s+([\w:]+)(?:\s*<\s*[\w:]+)?/gm;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findRubyBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: match[0].startsWith('module') ? 'interface' : 'class',
        filePath: fileIndex.path, line, endLine,
        code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  private findRubyBlockEnd(lines: string[], startLine: number): number {
    let depth = 1;
    const OPEN = /\b(?:def|class|module|if|unless|while|until|for|do|begin|case)\b/;
    const CLOSE = /\bend\b/;
    for (let i = startLine; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#') || line === '') continue;
      const opens = (line.match(OPEN) || []).length;
      const closes = (line.match(CLOSE) || []).length;
      depth += opens - closes;
      if (closes > 0 && depth <= 0) return i + 1;
    }
    return Math.min(startLine + 50, lines.length);
  }

  // ─── PHP ─────────────────────────────────────────────────────────────────────

  private parsePHP(content: string, lines: string[], fileIndex: FileIndex): void {
    const useRegex = /^use\s+([^;]+);/gm;
    let match;
    while ((match = useRegex.exec(content)) !== null) fileIndex.imports.push(match[1].trim());

    const requireRegex = /(?:require|include)(?:_once)?\s*(?:\(?\s*)?['"]([^'"]+)['"]/g;
    while ((match = requireRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const functionRegex = /(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+(\w+)\s*\([^)]*\)(?:\s*:\s*[\w?|\\]+)?/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractJavadoc(lines, line - 2),
      });
    }

    const classRegex = /(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+(\w+)(?:\s+extends\s+[\w\\]+)?(?:\s+implements\s+[\w\\, ]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: match[0].includes('interface') || match[0].includes('trait') ? 'interface' : 'class',
        filePath: fileIndex.path, line, endLine,
        code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Swift ───────────────────────────────────────────────────────────────────

  private parseSwift(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+(\w+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const funcRegex = /(?:(?:public|internal|private|fileprivate|open)\s+)?(?:static\s+)?(?:class\s+)?(?:mutating\s+)?(?:override\s+)?(?:async\s+)?func\s+(\w+)(?:<[^>]*>)?\s*\([^)]*\)(?:\s+(?:async\s+)?(?:throws\s+)?(?:->\s*[^{]+)?)?/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractLineCommentBlock(lines, line - 2),
      });
    }

    const typeRegex = /(?:(?:public|internal|private|fileprivate|open)\s+)?(?:final\s+)?(?:class|struct|protocol|enum|actor|extension)\s+(\w+)(?:<[^>]*>)?(?:\s*:\s*[^{]+)?/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const keyword = match[0].match(/\b(class|struct|protocol|enum|actor|extension)\b/)?.[1];
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1],
        type: keyword === 'protocol' ? 'interface' : keyword === 'class' || keyword === 'actor' ? 'class' : 'type',
        filePath: fileIndex.path, line, endLine,
        code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Kotlin ──────────────────────────────────────────────────────────────────

  private parseKotlin(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+([\w.]+(?:\.\*)?)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const funRegex = /(?:(?:public|private|protected|internal|override|open|abstract|tailrec|inline|infix|operator|suspend)\s+)*fun\s+(?:<[^>]*>\s+)?(\w+)\s*\([^)]*\)(?:\s*:\s*[^{=\n]+)?/g;
    while ((match = funRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractLineCommentBlock(lines, line - 2),
      });
    }

    const classRegex = /(?:(?:public|private|protected|internal|open|abstract|sealed|data|inner|value|annotation|enum)\s+)*(?:class|interface|object)\s+(\w+)(?:<[^>]*>)?(?:\s*[:(][^{]*)?\s*(?:\{|$)/g;
    while ((match = classRegex.exec(content)) !== null) {
      const keyword = match[0].match(/\b(class|interface|object)\b/)?.[1];
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: keyword === 'interface' ? 'interface' : 'class',
        filePath: fileIndex.path, line, endLine,
        code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Scala ───────────────────────────────────────────────────────────────────

  private parseScala(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+([\w.{}*]+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const defRegex = /(?:(?:override|private|protected|implicit|abstract|final|lazy)\s+)*def\s+(\w+)(?:\[[^\]]*\])?\s*\([^)]*\)(?:\s*:\s*[^={\n]+)?/g;
    while ((match = defRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const classRegex = /(?:(?:abstract|sealed|final|case|implicit)\s+)*(?:class|trait|object)\s+(\w+)(?:\[[^\]]*\])?(?:\s*(?:extends|with)\s+[^{]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const keyword = match[0].match(/\b(class|trait|object)\b/)?.[1];
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: keyword === 'trait' ? 'interface' : 'class',
        filePath: fileIndex.path, line, endLine,
        code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Shell / Bash ────────────────────────────────────────────────────────────

  private parseShell(content: string, lines: string[], fileIndex: FileIndex): void {
    const sourceRegex = /(?:\.|source)\s+["']?([^"'\s]+)["']?/g;
    let match;
    while ((match = sourceRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    // Both styles: name() { and function name() {
    const funcRegex = /(?:^|\n)(?:function\s+)?(\w+)\s*\(\s*\)\s*\{/gm;
    while ((match = funcRegex.exec(content)) !== null) {
      const name = match[1];
      if (['if', 'while', 'for', 'case', 'until', 'select'].includes(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0].trim(),
        docComment: this.extractLineCommentBlock(lines, line - 2),
      });
    }
  }

  // ─── SQL ─────────────────────────────────────────────────────────────────────

  private parseSQL(content: string, lines: string[], fileIndex: FileIndex): void {
    let match;

    const funcRegex = /CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s+(\w+)\s*\(/gi;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findSQLBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const tableRegex = /CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/gi;
    while ((match = tableRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findSQLBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  private findSQLBlockEnd(lines: string[], startLine: number): number {
    for (let i = startLine - 1; i < lines.length; i++) {
      if (lines[i].trim().endsWith(';')) return i + 1;
    }
    return Math.min(startLine + 30, lines.length);
  }

  // ─── Dart ────────────────────────────────────────────────────────────────────

  private parseDart(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+['"]([^'"]+)['"]/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const funcRegex = /(?:(?:static|abstract|@override|@protected|external)\s+)*(?:[\w<>[\]?]+\s+)+(\w+)\s*\([^)]*\)(?:\s*(?:async\*?|sync\*)?)?(?:\s*\{|=>)/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const name = match[1];
      if (['if', 'while', 'for', 'switch', 'catch', 'class', 'void'].includes(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const classRegex = /(?:abstract\s+)?(?:class|mixin|extension|enum)\s+(\w+)(?:<[^>]*>)?(?:\s+(?:extends|with|implements|on)\s+[^{]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  // ─── R ───────────────────────────────────────────────────────────────────────

  private parseR(content: string, lines: string[], fileIndex: FileIndex): void {
    const libRegex = /(?:library|require)\s*\(\s*["']?([\w.]+)["']?\s*\)/g;
    let match;
    while ((match = libRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const funcRegex = /^(\w+)\s*(?:<-|=)\s*function\s*\(/gm;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
        docComment: this.extractLineCommentBlock(lines, line - 2),
      });
    }

    // R setClass / R6Class patterns
    const classRegex = /(\w+)\s*(?:<-|=)\s*(?:setRefClass|R6Class|setClass)\s*\(\s*["'](\w+)["']/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2] || match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }
  }

  // ─── Elixir ──────────────────────────────────────────────────────────────────

  private parseElixir(content: string, lines: string[], fileIndex: FileIndex): void {
    const aliasRegex = /^(?:alias|import|require|use)\s+([\w.]+)/gm;
    let match;
    while ((match = aliasRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    const funcRegex = /(?:@doc[^@]*)?(?:def|defp|defmacro|defmacrop|defdelegate|defguard|defguardp)\s+(\w+)\s*(?:\([^)]*\))?(?:\s+when\s+[^do]+)?(?:\s+do|\s*,)/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findElixirBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
    }

    const moduleRegex = /defmodule\s+([\w.]+)\s+do/g;
    while ((match = moduleRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findElixirBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0],
      });
      fileIndex.exports.push(match[1]);
    }
  }

  private findElixirBlockEnd(lines: string[], startLine: number): number {
    let depth = 1;
    for (let i = startLine; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      // do/fn open new blocks
      if (/\bdo\b/.test(trimmed) || /\bfn\b/.test(trimmed)) depth++;
      if (/\bend\b/.test(trimmed)) {
        depth--;
        if (depth <= 0) return i + 1;
      }
    }
    return Math.min(startLine + 50, lines.length);
  }

  // ─── Haskell ─────────────────────────────────────────────────────────────────

  private parseHaskell(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+(?:qualified\s+)?(?:(?:"[^"]+")\s+)?([A-Z][\w.]+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) fileIndex.imports.push(match[1]);

    // Type signatures (e.g., functionName :: Type -> Type)
    const typeSigRegex = /^(\w+)\s*::\s*(.+)$/gm;
    const typeSigMap = new Map<string, string>();
    while ((match = typeSigRegex.exec(content)) !== null) typeSigMap.set(match[1], match[2].trim());

    // Function definitions (first occurrence of each name at top level)
    const funcRegex = /^([a-z_]\w*)\s+(?:[^=|!]+=|where)/gm;
    const seen = new Set<string>();
    while ((match = funcRegex.exec(content)) !== null) {
      const name = match[1];
      if (seen.has(name) || ['where', 'let', 'in', 'do', 'of', 'then', 'else'].includes(name)) continue;
      seen.add(name);
      const line = this.getLineNumber(content, match.index);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine: line + 5,
        code: lines.slice(line - 1, line + 5).join('\n'),
        signature: typeSigMap.has(name) ? `${name} :: ${typeSigMap.get(name)}` : match[0].trim(),
      });
    }

    // Data types
    const dataRegex = /^(?:data|newtype|type)\s+(\w+)(?:\s+[\w]+)*\s*=/gm;
    while ((match = dataRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine: line,
        code: lines[line - 1], signature: match[0].trim(),
      });
    }
  }

  // ─── Vue / Svelte ─────────────────────────────────────────────────────────────

  private parseVue(content: string, lines: string[], fileIndex: FileIndex): void {
    // Extract <script> or <script setup> block
    const scriptMatch = /<script(?:\s+[^>]*)?>([^]*?)<\/script>/i.exec(content);
    if (!scriptMatch) return;

    const scriptContent = scriptMatch[1];
    const scriptStart = content.indexOf(scriptMatch[1]);
    const scriptLines = content.substring(0, scriptStart).split('\n').length - 1;

    // Build adjusted lines array
    const scriptLineArr = scriptContent.split('\n');
    const adjustedLines = [...Array(scriptStart > 0 ? scriptLines : 0).fill(''), ...scriptLineArr];

    // Create a temporary fileIndex for script parsing
    const scriptFileIndex: FileIndex = {
      ...fileIndex,
      symbols: [], imports: [], exports: [],
    };

    // Determine if TypeScript (lang="ts")
    if (/<script\s[^>]*lang=["']ts["']/.test(scriptMatch[0])) {
      fileIndex.language = 'vue-ts';
    }

    this.parseJavaScriptTypeScript(scriptContent, adjustedLines, scriptFileIndex);
    fileIndex.symbols.push(...scriptFileIndex.symbols);
    fileIndex.imports.push(...scriptFileIndex.imports);
    fileIndex.exports.push(...scriptFileIndex.exports);
  }

  // ─── Block End Helpers ────────────────────────────────────────────────────────

  private getLineNumber(content: string, index: number): number {
    return content.substring(0, index).split('\n').length;
  }

  private findBlockEnd(lines: string[], startLine: number): number {
    let braceCount = 0;
    let foundStart = false;

    for (let i = startLine - 1; i < lines.length; i++) {
      // Skip string literals heuristically to avoid counting braces inside strings
      let inString = false;
      let stringChar = '';
      const line = lines[i];

      for (let j = 0; j < line.length; j++) {
        const ch = line[j];
        if (inString) {
          if (ch === '\\') { j++; continue; }
          if (ch === stringChar) inString = false;
        } else if (ch === '"' || ch === "'" || ch === '`') {
          inString = true; stringChar = ch;
        } else if (ch === '{') {
          braceCount++; foundStart = true;
        } else if (ch === '}') {
          braceCount--;
          if (foundStart && braceCount === 0) return i + 1;
        }
      }
    }

    return Math.min(startLine + 50, lines.length);
  }

  private findStatementEnd(lines: string[], startLine: number): number {
    for (let i = startLine - 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.endsWith(';')) return i + 1;
      if (i < lines.length - 1) {
        const next = lines[i + 1].trim();
        if (next && !next.startsWith('.') && !next.startsWith('(') && !next.startsWith('?')) return i + 1;
      }
    }
    return Math.min(startLine + 10, lines.length);
  }

  private findPythonBlockEnd(lines: string[], startLine: number): number {
    const baseIndent = lines[startLine - 1].search(/\S/);
    for (let i = startLine; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') continue;
      const indent = line.search(/\S/);
      if (indent <= baseIndent && indent !== -1) return i;
    }
    return lines.length;
  }

  private findLuaBlockEnd(lines: string[], startLine: number): number {
    let depth = 1;
    for (let i = startLine; i < lines.length; i++) {
      const line = lines[i].trim();
      if (/\b(?:function|if|for|while|do|repeat)\b/.test(line)) depth++;
      if (/\bend\b/.test(line) || /\buntil\b/.test(line)) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return Math.min(startLine + 50, lines.length);
  }

  private extractLineCommentBlock(lines: string[], endLineIdx: number): string | undefined {
    const comments: string[] = [];
    let i = endLineIdx;
    while (i >= 0 && (lines[i]?.trim().startsWith('//') || lines[i]?.trim().startsWith('#'))) {
      comments.unshift(lines[i].trim().replace(/^(?:\/\/|#)\s?/, ''));
      i--;
    }
    return comments.length > 0 ? comments.join('\n') : undefined;
  }

  // ─── Symbol Map Rebuild ───────────────────────────────────────────────────────

  private rebuildSymbolMap(): void {
    this.symbolMap.clear();
    for (const fileIndex of this.index.values()) {
      for (const symbol of fileIndex.symbols) {
        if (!this.symbolMap.has(symbol.name)) this.symbolMap.set(symbol.name, []);
        this.symbolMap.get(symbol.name)!.push(symbol);
      }
    }
  }

  // ─── Cache ────────────────────────────────────────────────────────────────────

  private getCachePath(rootPath: string): string {
    const hash = crypto.createHash('md5').update(rootPath).digest('hex');
    return path.join(rootPath, RepositoryIndexer.CACHE_DIR, `index-${hash}.json`);
  }

  private async loadFromCache(rootPath: string): Promise<boolean> {
    try {
      const cachePath = this.getCachePath(rootPath);
      const raw = await fs.readFile(cachePath, 'utf-8');
      const cache: CacheData = JSON.parse(raw);

      if (cache.version !== RepositoryIndexer.CACHE_VERSION) {
        console.error('Cache version mismatch, re-indexing...');
        return false;
      }
      if (cache.metadata.rootPath !== rootPath) {
        console.error('Cache path mismatch, re-indexing...');
        return false;
      }

      await this.loadIgnorePatterns();

      // Scan current files and their mtimes
      const currentFiles = await this.scanCurrentFiles(rootPath);

      this.index.clear();
      this.symbolMap.clear();
      this.mtimeMap.clear();
      this.languageCounts.clear();

      let hits = 0, misses = 0;

      // Reuse unchanged files from cache, re-parse changed/new files
      for (const [relativePath, currentMtime] of currentFiles.entries()) {
        const cached = cache.files[relativePath];
        if (cached && cached.mtime === currentMtime) {
          // Cache hit
          this.index.set(relativePath, cached.fileIndex);
          this.mtimeMap.set(relativePath, currentMtime);
          const lang = cached.fileIndex.language;
          this.languageCounts.set(lang, (this.languageCounts.get(lang) || 0) + 1);
          hits++;
        } else {
          // Cache miss — re-parse
          const fullPath = path.join(rootPath, relativePath);
          await this.indexFile(fullPath);
          misses++;
        }
      }

      // Count removed files (files in cache that no longer exist)
      const removed = Object.keys(cache.files).filter(p => !currentFiles.has(p)).length;

      this.rootPath = rootPath;
      this.rebuildSymbolMap();

      if (misses > 0 || removed > 0) {
        console.error(`Incremental update: ${hits} cached, ${misses} updated, ${removed} removed`);
        await this.saveToCache(rootPath);
      } else {
        console.error(`Cache hit: ${hits} files, ${this.getTotalSymbols()} symbols`);
      }

      return true;
    } catch {
      return false;
    }
  }

  private async scanCurrentFiles(rootPath: string): Promise<Map<string, number>> {
    const files = new Map<string, number>();
    const supportedExts = new Set(Object.keys(RepositoryIndexer.EXTENSION_MAP));

    const scan = async (dirPath: string): Promise<void> => {
      try {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        const tasks: Promise<void>[] = [];
        for (const entry of entries) {
          const fullPath = path.join(dirPath, entry.name);
          const relativePath = path.relative(rootPath, fullPath);
          if (this.shouldIgnore(relativePath)) continue;
          if (entry.isDirectory()) {
            tasks.push(scan(fullPath));
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            const extOrig = path.extname(entry.name);
            if (supportedExts.has(ext) || supportedExts.has(extOrig)) {
              tasks.push(
                fs.stat(fullPath).then(stat => { files.set(relativePath, stat.mtimeMs); }).catch(() => {})
              );
            }
          }
        }
        await Promise.all(tasks);
      } catch { /* ignore */ }
    };

    await scan(rootPath);
    return files;
  }

  private async saveToCache(rootPath: string): Promise<void> {
    try {
      const cachePath = this.getCachePath(rootPath);
      await fs.mkdir(path.dirname(cachePath), { recursive: true });

      const filesData: Record<string, FileCacheEntry> = {};
      for (const [filePath, fileIndex] of this.index.entries()) {
        filesData[filePath] = {
          mtime: this.mtimeMap.get(filePath) || 0,
          fileIndex,
        };
      }

      const cache: CacheData = {
        version: RepositoryIndexer.CACHE_VERSION,
        metadata: {
          version: RepositoryIndexer.CACHE_VERSION,
          rootPath,
          indexedAt: Date.now(),
          fileCount: this.index.size,
          symbolCount: this.getTotalSymbols(),
        },
        files: filesData,
        symbolMap: Object.fromEntries(this.symbolMap),
      };

      await fs.writeFile(cachePath, JSON.stringify(cache));
      console.error(`Cache saved: ${this.index.size} files, ${this.getTotalSymbols()} symbols`);
    } catch (error) {
      console.error('Failed to save cache:', error);
    }
  }

  async clearCache(rootPath: string): Promise<void> {
    try {
      await fs.unlink(this.getCachePath(rootPath));
      console.error('Cache cleared');
    } catch { /* not found */ }
  }

  // ─── Public Query Methods ─────────────────────────────────────────────────────

  getFileIndex(filePath: string): FileIndex | undefined {
    const normalized = path.normalize(filePath);
    let result = this.index.get(normalized);
    if (!result) {
      for (const [key, value] of this.index.entries()) {
        if (path.normalize(key) === normalized) { result = value; break; }
      }
    }
    return result;
  }

  findSymbols(name: string, type?: string): Symbol[] {
    const symbols = this.symbolMap.get(name) || [];
    return type && type !== 'any' ? symbols.filter(s => s.type === type) : symbols;
  }

  searchSymbols(query: string): Symbol[] {
    const lowerQuery = query.toLowerCase();
    const results: Symbol[] = [];
    for (const [name, symbols] of this.symbolMap.entries()) {
      if (name.toLowerCase().includes(lowerQuery)) results.push(...symbols);
    }
    return results;
  }

  getAllFiles(): FileIndex[] {
    return Array.from(this.index.values());
  }

  getStats() {
    const langBreakdown = Object.fromEntries(this.languageCounts);
    return {
      totalFiles: this.index.size,
      totalSymbols: this.getTotalSymbols(),
      skippedLarge: this.skippedLargeCount,
      skippedUnsupported: this.skippedUnsupportedCount,
      languages: langBreakdown,
    };
  }

  private getTotalSymbols(): number {
    let count = 0;
    for (const symbols of this.symbolMap.values()) count += symbols.length;
    return count;
  }

  getRootPath(): string {
    return this.rootPath;
  }

  getSupportedLanguages(): string[] {
    return [...new Set(Object.values(RepositoryIndexer.EXTENSION_MAP))].sort();
  }
}
