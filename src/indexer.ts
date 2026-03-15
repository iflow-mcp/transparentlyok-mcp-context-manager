import * as fs from 'fs/promises';
import { Dirent } from 'fs';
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
  content?: string; // Raw file content for full-text search
}

interface CacheMetadata {
  version: string;
  rootPath: string;
  indexedAt: number;
  fileCount: number;
  symbolCount: number;
}

interface CacheEntry {
  lastModified: number;
  fileIndex: FileIndex;
}

export class RepositoryIndexer {
  private index: Map<string, FileIndex> = new Map();
  private symbolMap: Map<string, Symbol[]> = new Map();
  private rootPath: string = '';
  private ignorePatterns: string[] = [];
  private static readonly CACHE_VERSION = '2.0.0';
  private static readonly CACHE_DIR = '.mcp-cache';
  private static readonly MAX_FILE_SIZE = 512 * 1024; // 512 KB
  private static readonly INDEX_CONCURRENCY = 16;

  // Indexing progress stats (reset each full index run)
  private skippedLargeCount: number = 0;
  private skippedUnsupportedCount: number = 0;

  // All supported extensions as a set for fast lookup
  private static readonly SUPPORTED_EXTENSIONS = new Set([
    // JavaScript / TypeScript
    '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs',
    // Python
    '.py', '.pyw',
    // Go
    '.go',
    // Rust
    '.rs',
    // Java
    '.java',
    // C / C++
    '.c', '.cpp', '.cc', '.cxx', '.h', '.hpp', '.hxx',
    // C#
    '.cs',
    // F#
    '.fs', '.fsx', '.fsi',
    // VB.NET
    '.vb',
    // Lua / Luau
    '.lua', '.luau',
    // Ruby
    '.rb', '.rake',
    // PHP
    '.php', '.phtml',
    // Swift
    '.swift',
    // Kotlin
    '.kt', '.kts',
    // Scala
    '.scala', '.sc',
    // Shell / Bash / Zsh
    '.sh', '.bash', '.zsh', '.fish',
    // PowerShell
    '.ps1', '.psm1', '.psd1',
    // SQL
    '.sql',
    // Dart
    '.dart',
    // Elixir
    '.ex', '.exs',
    // Zig
    '.zig',
    // R
    '.r', '.R',
  ]);

  constructor() {
    this.ignorePatterns = [];
  }

  async indexRepository(rootPath: string, forceReindex: boolean = false): Promise<void> {
    this.rootPath = rootPath;

    // Load ignore patterns first — needed before any cache/scan work
    await this.loadIgnorePatterns();

    if (!forceReindex) {
      const loaded = await this.loadFromCache(rootPath);
      if (loaded) {
        const stats = this.getStats();
        console.error(`Loaded from cache: ${this.index.size} files, ${this.getTotalSymbols()} symbols`);
        return;
      }
    }

    // Full re-index
    this.index.clear();
    this.symbolMap.clear();
    this.skippedLargeCount = 0;
    this.skippedUnsupportedCount = 0;

    console.error(`Scanning ${rootPath} ...`);
    const allFiles = await this.collectFiles(rootPath);
    console.error(`Found ${allFiles.length} source files. Indexing...`);

    await this.indexFilesParallel(allFiles);

    console.error(`Indexed ${this.index.size} files, ${this.getTotalSymbols()} symbols`);
    if (this.skippedLargeCount > 0 || this.skippedUnsupportedCount > 0) {
      console.error(`Skipped: ${this.skippedLargeCount} too large, ${this.skippedUnsupportedCount} unsupported`);
    }

    await this.saveToCache(rootPath);
  }

  // ─── Ignore patterns ──────────────────────────────────────────────────────

  private async loadIgnorePatterns(): Promise<void> {
    // Default patterns
    this.ignorePatterns = [
      // Node / JS
      'node_modules',
      'dist',
      'build',
      'coverage',
      '.next',
      '.nuxt',
      'out',
      '.cache',
      '*.min.js',
      '*.map',
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      // VCS
      '.git',
      // .NET / C# — CRITICAL: every project has bin/ and obj/
      'bin',
      'obj',
      '.vs',
      'packages',     // NuGet packages (legacy folder restore)
      'TestResults',
      'publish',
      'artifacts',
      '.nuget',
      // C# auto-generated source files
      '*.designer.cs',  // Windows Forms / WPF designer code
      '*.g.cs',         // Roslyn source generators
      '*.g.i.cs',       // Roslyn incremental generators
      // Python
      '__pycache__',
      '.venv',
      'venv',
      '*.pyc',
      // Java / Maven / Gradle
      'target',
      '.gradle',
      // General
      'vendor',
    ];

    // Load from multiple ignore files in order
    const ignoreFiles = ['.gitignore', '.npmignore', '.dockerignore'];
    for (const ignoreFile of ignoreFiles) {
      const ignoreFilePath = path.join(this.rootPath, ignoreFile);
      try {
        const content = await fs.readFile(ignoreFilePath, 'utf-8');
        const lines = content
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#'));
        this.ignorePatterns.push(...lines);
      } catch {
        // File doesn't exist — that's fine
      }
    }

    // Deduplicate
    this.ignorePatterns = [...new Set(this.ignorePatterns)];
  }

  private shouldIgnore(relativePath: string): boolean {
    const parts = relativePath.split(path.sep);

    for (const pattern of this.ignorePatterns) {
      // Exact match
      if (relativePath === pattern) return true;

      // Directory/path segment match
      if (parts.includes(pattern)) return true;

      // Wildcard match
      if (pattern.includes('*')) {
        const regexPattern = pattern.replace(/\./g, '\\.').replace(/\*/g, '.*');
        const regex = new RegExp(`^${regexPattern}$`);
        if (regex.test(relativePath) || regex.test(path.basename(relativePath))) {
          return true;
        }
      }

      // Trailing slash: "dist/" matches "dist/file.js"
      if (pattern.endsWith('/') && relativePath.startsWith(pattern)) {
        return true;
      }
    }

    return false;
  }

  // ─── Parallel file collection & indexing ──────────────────────────────────

  /** Walk the directory tree in parallel, collecting all source file paths. */
  private async collectFiles(dirPath: string): Promise<string[]> {
    const files: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      const subdirs: string[] = [];
      for (const entry of entries) {
        // Skip symlinks to avoid loops
        if (entry.isSymbolicLink()) continue;

        const fullPath = path.join(dir, entry.name);
        const relativePath = path.relative(this.rootPath, fullPath);

        if (this.shouldIgnore(relativePath)) continue;

        if (entry.isDirectory()) {
          subdirs.push(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          // R has uppercase extension variant
          const extOriginal = path.extname(entry.name);
          if (RepositoryIndexer.SUPPORTED_EXTENSIONS.has(ext) || RepositoryIndexer.SUPPORTED_EXTENSIONS.has(extOriginal)) {
            files.push(fullPath);
          }
        }
      }

      // Recurse into subdirectories in parallel
      await Promise.all(subdirs.map(walk));
    };

    await walk(dirPath);
    return files;
  }

  /** Index files in parallel batches. */
  private async indexFilesParallel(files: string[]): Promise<void> {
    const concurrency = RepositoryIndexer.INDEX_CONCURRENCY;
    let processed = 0;

    for (let i = 0; i < files.length; i += concurrency) {
      const batch = files.slice(i, i + concurrency);
      await Promise.all(batch.map((f) => this.indexFile(f)));
      processed += batch.length;

      if (files.length > 200 && processed % 200 === 0 && processed < files.length) {
        console.error(`  ${processed}/${files.length} files indexed...`);
      }
    }
  }

  // ─── File indexing ────────────────────────────────────────────────────────

  private async indexFile(filePath: string): Promise<void> {
    const ext = path.extname(filePath);
    const extLower = ext.toLowerCase();

    if (
      !RepositoryIndexer.SUPPORTED_EXTENSIONS.has(ext) &&
      !RepositoryIndexer.SUPPORTED_EXTENSIONS.has(extLower)
    ) {
      this.skippedUnsupportedCount++;
      return;
    }

    try {
      const stats = await fs.stat(filePath);

      if (stats.size > RepositoryIndexer.MAX_FILE_SIZE) {
        this.skippedLargeCount++;
        console.error(`Skipping large file (${Math.round(stats.size / 1024)}KB): ${path.relative(this.rootPath, filePath)}`);
        return;
      }

      const content = await fs.readFile(filePath, 'utf-8');
      const lines = content.split('\n');
      const language = this.detectLanguage(extLower || ext);

      const fileIndex: FileIndex = {
        path: path.relative(this.rootPath, filePath),
        symbols: [],
        imports: [],
        exports: [],
        size: stats.size,
        lines: lines.length,
        language,
        content,
      };

      // Dispatch to language-specific parser
      switch (language) {
        case 'typescript':
        case 'javascript':
          this.parseJavaScriptTypeScript(content, lines, fileIndex);
          break;
        case 'python':      this.parsePython(content, lines, fileIndex); break;
        case 'go':          this.parseGo(content, lines, fileIndex); break;
        case 'rust':        this.parseRust(content, lines, fileIndex); break;
        case 'java':        this.parseJava(content, lines, fileIndex); break;
        case 'c':
        case 'cpp':         this.parseCpp(content, lines, fileIndex); break;
        case 'csharp':      this.parseCSharp(content, lines, fileIndex); break;
        case 'fsharp':      this.parseFSharp(content, lines, fileIndex); break;
        case 'vbnet':       this.parseVBNet(content, lines, fileIndex); break;
        case 'lua':         this.parseLua(content, lines, fileIndex); break;
        case 'ruby':        this.parseRuby(content, lines, fileIndex); break;
        case 'php':         this.parsePHP(content, lines, fileIndex); break;
        case 'swift':       this.parseSwift(content, lines, fileIndex); break;
        case 'kotlin':      this.parseKotlin(content, lines, fileIndex); break;
        case 'scala':       this.parseScala(content, lines, fileIndex); break;
        case 'shell':       this.parseShell(content, lines, fileIndex); break;
        case 'powershell':  this.parsePowerShell(content, lines, fileIndex); break;
        case 'sql':         this.parseSQL(content, lines, fileIndex); break;
        case 'dart':        this.parseDart(content, lines, fileIndex); break;
        case 'elixir':      this.parseElixir(content, lines, fileIndex); break;
        case 'zig':         this.parseZig(content, lines, fileIndex); break;
        case 'r':           this.parseR(content, lines, fileIndex); break;
      }

      this.index.set(fileIndex.path, fileIndex);

      // Update symbol map
      for (const symbol of fileIndex.symbols) {
        if (!this.symbolMap.has(symbol.name)) {
          this.symbolMap.set(symbol.name, []);
        }
        this.symbolMap.get(symbol.name)!.push(symbol);
      }
    } catch (error) {
      console.error(`Error indexing ${filePath}:`, error);
    }
  }

  private detectLanguage(ext: string): string {
    const map: Record<string, string> = {
      '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
      '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
      '.py': 'python', '.pyw': 'python',
      '.go': 'go',
      '.rs': 'rust',
      '.java': 'java',
      '.c': 'c', '.h': 'c',
      '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hxx': 'cpp',
      '.cs': 'csharp',
      '.fs': 'fsharp', '.fsx': 'fsharp', '.fsi': 'fsharp',
      '.vb': 'vbnet',
      '.lua': 'lua', '.luau': 'lua',
      '.rb': 'ruby', '.rake': 'ruby',
      '.php': 'php', '.phtml': 'php',
      '.swift': 'swift',
      '.kt': 'kotlin', '.kts': 'kotlin',
      '.scala': 'scala', '.sc': 'scala',
      '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.fish': 'shell',
      '.ps1': 'powershell', '.psm1': 'powershell', '.psd1': 'powershell',
      '.sql': 'sql',
      '.dart': 'dart',
      '.ex': 'elixir', '.exs': 'elixir',
      '.zig': 'zig',
      '.r': 'r',
    };
    return map[ext.toLowerCase()] || 'unknown';
  }

  // ─── JavaScript / TypeScript ──────────────────────────────────────────────

  private parseJavaScriptTypeScript(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /import\s+(?:{[^}]+}|[\w*]+)?\s*(?:,\s*{[^}]+})?\s*from\s+['"]([^'"]+)['"]/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const exportRegex = /export\s+(?:default\s+)?(?:const|let|var|function|class|interface|type|enum)\s+([\w]+)/g;
    while ((match = exportRegex.exec(content)) !== null) {
      fileIndex.exports.push(match[1]);
    }

    this.parseFunctions(content, lines, fileIndex);
    this.parseClasses(content, lines, fileIndex);
    this.parseTypesInterfaces(content, lines, fileIndex);
    this.parseVariables(content, lines, fileIndex);
  }

  private parseFunctions(content: string, lines: string[], fileIndex: FileIndex): void {
    const functionRegex = /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\([^)]*\)/g;
    let match;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const arrowRegex = /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s+)?\([^)]*\)\s*=>/g;
    while ((match = arrowRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findStatementEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  private parseClasses(content: string, lines: string[], fileIndex: FileIndex): void {
    const classRegex = /(?:export\s+)?(?:abstract\s+)?class\s+(\w+)(?:\s+extends\s+\w+)?(?:\s+implements\s+[\w,\s]+)?/g;
    let match;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  private parseTypesInterfaces(content: string, lines: string[], fileIndex: FileIndex): void {
    const interfaceRegex = /(?:export\s+)?interface\s+(\w+)/g;
    let match;
    while ((match = interfaceRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'interface', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const typeRegex = /(?:export\s+)?type\s+(\w+)\s*=/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findStatementEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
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
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Python ───────────────────────────────────────────────────────────────

  private parsePython(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^(?:from\s+[\w.]+\s+)?import\s+(.+)$/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1].trim());
    }

    const functionRegex = /^(?:async\s+)?def\s+(\w+)\s*\([^)]*\):/gm;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findPythonBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const classRegex = /^class\s+(\w+)(?:\([^)]*\))?:/gm;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findPythonBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Go ───────────────────────────────────────────────────────────────────

  private parseGo(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /import\s+(?:"([^"]+)"|[(]([^)]+)[)])/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1] || match[2]);
    }

    const functionRegex = /func\s+(?:\([^)]+\)\s+)?(\w+)\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const typeRegex = /type\s+(\w+)\s+(?:struct|interface)/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── Rust ─────────────────────────────────────────────────────────────────

  private parseRust(content: string, lines: string[], fileIndex: FileIndex): void {
    const useRegex = /use\s+([^;]+);/g;
    let match;
    while ((match = useRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const functionRegex = /(?:pub\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+(\w+)\s*(?:<[^>]+>)?\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const structRegex = /(?:pub\s+)?(struct|enum|trait)\s+(\w+)(?:<[^>]+>)?/g;
    while ((match = structRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'trait' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const implRegex = /impl(?:<[^>]+>)?\s+(?:[\w:]+\s+for\s+)?(\w+)/g;
    while ((match = implRegex.exec(content)) !== null) {
      fileIndex.exports.push(match[1]);
    }
  }

  // ─── Java ─────────────────────────────────────────────────────────────────

  private parseJava(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /import\s+(?:static\s+)?([^;]+);/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const packageRegex = /package\s+([^;]+);/g;
    while ((match = packageRegex.exec(content)) !== null) {
      fileIndex.exports.push(match[1]);
    }

    const methodRegex = /(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:synchronized\s+)?(?:abstract\s+)?(?:<[^>]+>\s+)?[\w<>[\]]+\s+(\w+)\s*\([^)]*\)(?:\s+throws\s+[^{]+)?/g;
    while ((match = methodRegex.exec(content)) !== null) {
      const name = match[1];
      if (['if', 'while', 'for', 'switch', 'catch', 'synchronized'].includes(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const classRegex = /(?:public|private|protected)?\s*(?:abstract\s+|final\s+)?(class|interface|enum)\s+(\w+)(?:<[^>]+>)?(?:\s+extends\s+[\w<>,\s]+)?(?:\s+implements\s+[\w<>,\s]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'interface' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── C / C++ ──────────────────────────────────────────────────────────────

  private parseCpp(content: string, lines: string[], fileIndex: FileIndex): void {
    const includeRegex = /#include\s+[<"]([^>"]+)[>"]/g;
    let match;
    while ((match = includeRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const functionRegex = /(?:^|\n)\s*(?:static\s+|inline\s+|virtual\s+|extern\s+)*(?:[\w:]+(?:<[^>]+>)?)\s+(\w+)\s*\([^)]*\)\s*(?:const\s+)?(?:override\s+)?(?:noexcept\s+)?[{;]/gm;
    while ((match = functionRegex.exec(content)) !== null) {
      const name = match[1];
      if (['if', 'while', 'for', 'switch', 'catch'].includes(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const classRegex = /(?:class|struct)\s+(?:__declspec\([^)]+\)\s+)?(\w+)(?:\s*:\s*(?:public|private|protected)\s+[\w:,\s]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }
  }

  // ─── C# ───────────────────────────────────────────────────────────────────

  private parseCSharp(content: string, lines: string[], fileIndex: FileIndex): void {
    const usingRegex = /using\s+(?:static\s+)?([^;]+);/g;
    let match;
    while ((match = usingRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1].trim());
    }

    const namespaceRegex = /namespace\s+([\w.]+)/g;
    while ((match = namespaceRegex.exec(content)) !== null) {
      fileIndex.exports.push(match[1]);
    }

    const methodRegex = /(?:public|private|protected|internal)?\s*(?:static\s+)?(?:async\s+)?(?:virtual\s+)?(?:override\s+)?[\w<>[\]]+\s+(\w+)\s*\([^)]*\)\s*(?:where\s+[^{]+)?{/g;
    while ((match = methodRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0].replace(/\s*{$/, ''),
      });
    }

    const classRegex = /(?:public|private|internal)?\s*(?:abstract\s+|sealed\s+|static\s+)?(class|interface|struct|record)\s+(\w+)(?:<[^>]+>)?(?:\s*:\s*[^{]+)?/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'interface' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const propertyRegex = /(?:public|private|protected|internal)\s+(?:static\s+)?[\w<>[\]]+\s+(\w+)\s*{\s*get/g;
    while ((match = propertyRegex.exec(content)) !== null) {
      const ln = this.getLineNumber(content, match.index);
      fileIndex.symbols.push({
        name: match[1], type: 'variable', filePath: fileIndex.path,
        line: ln, endLine: ln, code: match[0], signature: match[0],
      });
    }
  }

  // ─── F# ───────────────────────────────────────────────────────────────────

  private parseFSharp(content: string, lines: string[], fileIndex: FileIndex): void {
    const openRegex = /^open\s+([\w.]+)/gm;
    let match;
    while ((match = openRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    // let / let rec bindings (functions and values)
    const letRegex = /^(?:let|let rec)\s+(?:inline\s+)?(\w+)(?:\s+[^=\n(]+)?\s*=/gm;
    while ((match = letRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findIndentBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // type definitions
    const typeRegex = /^type\s+(\w+)(?:<[^>]+>)?/gm;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findIndentBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // module definitions
    const moduleRegex = /^module\s+(?:rec\s+)?(\w+)/gm;
    while ((match = moduleRegex.exec(content)) !== null) {
      fileIndex.exports.push(match[1]);
    }
  }

  // ─── VB.NET ───────────────────────────────────────────────────────────────

  private parseVBNet(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^Imports\s+([\w.]+)/gmi;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const methodRegex = /^\s*(?:(?:Public|Private|Protected|Friend|Shared|Overrides|Overridable|MustOverride|Async)\s+)*(Sub|Function)\s+(\w+)\s*(?:\([^)]*\))?/gmi;
    while ((match = methodRegex.exec(content)) !== null) {
      const keyword = match[1];
      const name = match[2];
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findVBBlockEnd(lines, line, keyword);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const classRegex = /^\s*(?:(?:Public|Private|Friend|MustInherit|NotInheritable)\s+)*(Class|Interface|Module|Structure|Enum)\s+(\w+)/gmi;
    while ((match = classRegex.exec(content)) !== null) {
      const keyword = match[1];
      const name = match[2];
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findVBBlockEnd(lines, line, keyword);
      fileIndex.symbols.push({
        name, type: keyword.toLowerCase() === 'interface' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── Lua ──────────────────────────────────────────────────────────────────

  private parseLua(content: string, lines: string[], fileIndex: FileIndex): void {
    const requireRegex = /(?:local\s+\w+\s*=\s*)?require\s*\(?\s*["']([^"']+)["']\s*\)?/g;
    let match;
    while ((match = requireRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const functionRegex = /(?:local\s+)?function\s+([:\w.]+)\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findLuaBlockEnd(lines, line);
      const name = match[1].split(/[.:]/).pop() || match[1];
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0],
      });
    }

    const typeRegex = /(?:export\s+)?type\s+(\w+)\s*=/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine: line, code: lines[line - 1], signature: match[0],
      });
    }
  }

  // ─── Ruby ─────────────────────────────────────────────────────────────────

  private parseRuby(content: string, lines: string[], fileIndex: FileIndex): void {
    const requireRegex = /^\s*(?:require|require_relative|autoload\s+:\w+,)\s+['"]([^'"]+)['"]/gm;
    let match;
    while ((match = requireRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    // Methods: def name / def self.name
    const methodRegex = /^\s*def\s+(?:self\.)?(\w+[?!]?)\s*(?:\([^)]*\))?/gm;
    while ((match = methodRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findRubyBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // Classes and modules
    const classRegex = /^\s*(class|module)\s+([\w:]+)/gm;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findRubyBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'module' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── PHP ──────────────────────────────────────────────────────────────────

  private parsePHP(content: string, lines: string[], fileIndex: FileIndex): void {
    const useRegex = /^use\s+([^;{]+);/gm;
    let match;
    while ((match = useRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1].trim());
    }

    const functionRegex = /(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+(\w+)\s*\([^)]*\)/g;
    while ((match = functionRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const classRegex = /(?:(?:abstract|final)\s+)?(class|interface|trait|enum)\s+(\w+)/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'interface' || match[1] === 'trait' ? 'interface' : 'class',
        filePath: fileIndex.path, line, endLine,
        code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── Swift ────────────────────────────────────────────────────────────────

  private parseSwift(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+(\w+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const funcRegex = /(?:(?:public|private|internal|fileprivate|open|package)\s+)?(?:(?:static|class|override|mutating|nonmutating)\s+)?func\s+(\w+)\s*(?:<[^>]+>)?\s*\([^)]*\)/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const typeRegex = /(?:(?:public|private|internal|fileprivate|open|package)\s+)?(?:final\s+)?(class|struct|protocol|enum|actor|extension)\s+(\w+)/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      const symbolType = match[1] === 'protocol' ? 'interface' : ['struct', 'enum'].includes(match[1]) ? 'type' : 'class';
      fileIndex.symbols.push({
        name: match[2], type: symbolType, filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── Kotlin ───────────────────────────────────────────────────────────────

  private parseKotlin(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+([^\n]+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1].trim());
    }

    const funcRegex = /(?:(?:public|private|protected|internal)\s+)?(?:(?:suspend|inline|infix|operator|override|tailrec)\s+)*fun\s+(?:<[^>]+>\s+)?(\w+)\s*\([^)]*\)/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const classRegex = /(?:(?:public|private|protected|internal|sealed|abstract|open|data|enum|annotation|value|inner)\s+)*(class|interface|object)\s+(\w+)/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'interface' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── Scala ────────────────────────────────────────────────────────────────

  private parseScala(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+([^\n]+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1].trim());
    }

    const defRegex = /(?:(?:override|abstract|private|protected|implicit|final|inline)\s+)*def\s+(\w+)\s*(?:\[[^\]]+\])?\s*\(/g;
    while ((match = defRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const classRegex = /(?:(?:case|abstract|sealed|final|implicit|open)\s+)*(class|trait|object|enum)\s+(\w+)/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: match[1] === 'trait' ? 'interface' : 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    const typeRegex = /^\s*type\s+(\w+)\s*(?:\[[^\]]+\])?\s*=/gm;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine: line, code: lines[line - 1], signature: match[0].trim(),
      });
    }
  }

  // ─── Shell / Bash ─────────────────────────────────────────────────────────

  private parseShell(content: string, lines: string[], fileIndex: FileIndex): void {
    const sourceRegex = /^\s*(?:source|\.)\s+([\w./~${}"-]+)/gm;
    let match;
    while ((match = sourceRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    // Both styles: name() { and function name {
    const funcRegex = /^(?:function\s+(\w+)\s*(?:\(\s*\))?\s*\{|(\w+)\s*\(\s*\)\s*\{)/gm;
    while ((match = funcRegex.exec(content)) !== null) {
      const name = match[1] || match[2];
      if (['if', 'while', 'for', 'case', 'then', 'else'].includes(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── PowerShell ───────────────────────────────────────────────────────────

  private parsePowerShell(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /Import-Module\s+['"]?([^'"\s]+)['"]?/gi;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const funcRegex = /^function\s+([\w-]+)\s*(?:\([^)]*\))?\s*\{/gmi;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // PowerShell 5+ classes
    const classRegex = /^class\s+(\w+)(?:\s*:\s*[\w,\s]+)?\s*\{/gmi;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // Exported cmdlet bindings (functions with [CmdletBinding()])
    const cmdletRegex = /\[CmdletBinding[^\]]*\][^\n]*\n\s*param\s*\(/gi;
    while ((match = cmdletRegex.exec(content)) !== null) {
      fileIndex.exports.push('cmdlet');
    }
  }

  // ─── SQL ──────────────────────────────────────────────────────────────────

  private parseSQL(content: string, lines: string[], fileIndex: FileIndex): void {
    const createRegex = /CREATE\s+(?:OR\s+REPLACE\s+)?(?:(PROCEDURE|FUNCTION|VIEW|TABLE|TRIGGER|INDEX|TYPE|SCHEMA))\s+(?:[\w.`"[\]]+\.)?([`"[\]]?\w+[`"[\]]?)/gi;
    let match;
    while ((match = createRegex.exec(content)) !== null) {
      const keyword = match[1].toLowerCase();
      const name = match[2].replace(/[`"[\]]/g, '');
      const line = this.getLineNumber(content, match.index);
      const symbolType = ['procedure', 'function'].includes(keyword) ? 'function'
        : keyword === 'view' ? 'interface'
        : 'class';
      fileIndex.symbols.push({
        name, type: symbolType, filePath: fileIndex.path,
        line, endLine: Math.min(line + 20, lines.length),
        code: lines.slice(line - 1, Math.min(line + 20, lines.length)).join('\n'),
        signature: match[0].trim(),
      });
    }
  }

  // ─── Dart ─────────────────────────────────────────────────────────────────

  private parseDart(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^import\s+['"]([^'"]+)['"]/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const funcRegex = /(?:(?:static|async)\s+)?(?:[\w<>?[\]]+\s+)+(\w+)\s*\([^)]*\)\s*(?:async\s*)?\{/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const name = match[1];
      if (['if', 'while', 'for', 'switch', 'catch', 'else'].includes(name)) continue;
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name, type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'),
        signature: match[0].replace(/\s*\{$/, '').trim(),
      });
    }

    const classRegex = /(?:(?:abstract|base|final|sealed|mixin)\s+)*(class|mixin|enum|extension)\s+(\w+)/g;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[2], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── Elixir ───────────────────────────────────────────────────────────────

  private parseElixir(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /^\s*(?:alias|import|use|require)\s+([\w.]+)/gm;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    // def and defp (public and private functions)
    const defRegex = /^\s*defp?\s+(\w+[\?!]?)\s*\(/gm;
    while ((match = defRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findElixirBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // defmodule, defprotocol, defimpl
    const moduleRegex = /^\s*(?:defmodule|defprotocol)\s+([\w.]+)/gm;
    while ((match = moduleRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findElixirBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'class', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // defmacro
    const macroRegex = /^\s*defmacrop?\s+(\w+[\?!]?)\s*\(/gm;
    while ((match = macroRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findElixirBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── Zig ──────────────────────────────────────────────────────────────────

  private parseZig(content: string, lines: string[], fileIndex: FileIndex): void {
    const importRegex = /@import\("([^"]+)"\)/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    const funcRegex = /(?:pub\s+)?(?:export\s+)?(?:extern\s+)?fn\s+(\w+)\s*\(/g;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // const Name = struct/union/enum { ...
    const typeRegex = /(?:pub\s+)?const\s+(\w+)\s*=\s*(?:packed\s+|extern\s+)?(?:struct|union|enum|opaque)\s*\{/g;
    while ((match = typeRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'type', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }
  }

  // ─── R ────────────────────────────────────────────────────────────────────

  private parseR(content: string, lines: string[], fileIndex: FileIndex): void {
    const libRegex = /(?:library|require)\s*\(\s*['"]?(\w+)['"]?\s*\)/g;
    let match;
    while ((match = libRegex.exec(content)) !== null) {
      fileIndex.imports.push(match[1]);
    }

    // name <- function(...) or name = function(...)
    const funcRegex = /^(\w+)\s*(?:<-|=)\s*function\s*\(/gm;
    while ((match = funcRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      const endLine = this.findBlockEnd(lines, line);
      fileIndex.symbols.push({
        name: match[1], type: 'function', filePath: fileIndex.path,
        line, endLine, code: lines.slice(line - 1, endLine).join('\n'), signature: match[0].trim(),
      });
    }

    // R5/R6/setRefClass class definitions
    const classRegex = /^(\w+)\s*<-\s*(?:R6Class|setRefClass|setClass)\s*\(\s*['"](\w+)['"]/gm;
    while ((match = classRegex.exec(content)) !== null) {
      const line = this.getLineNumber(content, match.index);
      fileIndex.symbols.push({
        name: match[2] || match[1], type: 'class', filePath: fileIndex.path,
        line, endLine: line, code: lines[line - 1], signature: match[0].trim(),
      });
    }
  }

  // ─── Block-end helpers ────────────────────────────────────────────────────

  private getLineNumber(content: string, index: number): number {
    return content.substring(0, index).split('\n').length;
  }

  /** Brace-matching block end (C-family, JS, Java, Go, Swift, Kotlin, etc.) */
  private findBlockEnd(lines: string[], startLine: number): number {
    let braceCount = 0;
    let foundStart = false;

    for (let i = startLine - 1; i < lines.length; i++) {
      for (const char of lines[i]) {
        if (char === '{') { braceCount++; foundStart = true; }
        else if (char === '}') {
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
      if (line.endsWith(';') || line.endsWith(',')) return i + 1;
      if (i < lines.length - 1) {
        const nextLine = lines[i + 1].trim();
        if (nextLine && !nextLine.startsWith('.') && !nextLine.startsWith('(')) return i + 1;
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

  /** Indentation-based block end (F#, etc.) */
  private findIndentBlockEnd(lines: string[], startLine: number): number {
    const baseIndent = lines[startLine - 1].search(/\S/);
    for (let i = startLine; i < lines.length; i++) {
      if (lines[i].trim() === '') continue;
      const indent = lines[i].search(/\S/);
      if (indent <= baseIndent && indent !== -1) return i;
    }
    return Math.min(startLine + 30, lines.length);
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

  private findRubyBlockEnd(lines: string[], startLine: number): number {
    const blockOpeners = /\b(def|class|module|do|if|unless|while|until|for|begin|case)\b/;
    let depth = 0;

    for (let i = startLine - 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (blockOpeners.test(trimmed) && !trimmed.match(/\bend\b/)) depth++;
      if (/^\s*end\b/.test(lines[i])) {
        depth--;
        if (depth <= 0) return i + 1;
      }
    }
    return Math.min(startLine + 50, lines.length);
  }

  private findVBBlockEnd(lines: string[], startLine: number, keyword: string): number {
    const endPattern = new RegExp(`^\\s*End\\s+${keyword}\\b`, 'i');
    for (let i = startLine; i < lines.length; i++) {
      if (endPattern.test(lines[i])) return i + 1;
    }
    return Math.min(startLine + 50, lines.length);
  }

  private findElixirBlockEnd(lines: string[], startLine: number): number {
    let depth = 0;
    for (let i = startLine - 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/\bdo\b/.test(trimmed) && !/\bend\b/.test(trimmed)) depth++;
      if (/^\s*end\b/.test(lines[i])) {
        depth--;
        if (depth <= 0) return i + 1;
      }
    }
    return Math.min(startLine + 50, lines.length);
  }

  // ─── Public query methods ─────────────────────────────────────────────────

  getFileIndex(filePath: string): FileIndex | undefined {
    const normalizedPath = path.normalize(filePath);
    let fileIndex = this.index.get(normalizedPath);
    if (!fileIndex) {
      for (const [key, value] of this.index.entries()) {
        if (path.normalize(key) === normalizedPath) {
          fileIndex = value;
          break;
        }
      }
    }
    return fileIndex;
  }

  findSymbols(name: string, type?: string): Symbol[] {
    const symbols = this.symbolMap.get(name) || [];
    if (type && type !== 'any') {
      return symbols.filter((s) => s.type === type);
    }
    return symbols;
  }

  searchSymbols(query: string): Symbol[] {
    const results: Symbol[] = [];
    const lowerQuery = query.toLowerCase();
    for (const [name, symbols] of this.symbolMap.entries()) {
      if (name.toLowerCase().includes(lowerQuery)) {
        results.push(...symbols);
      }
    }
    return results;
  }

  getAllFiles(): FileIndex[] {
    return Array.from(this.index.values());
  }

  getStats() {
    // Language breakdown
    const byLanguage: Record<string, number> = {};
    for (const file of this.index.values()) {
      byLanguage[file.language] = (byLanguage[file.language] || 0) + 1;
    }

    return {
      totalFiles: this.index.size,
      totalSymbols: this.getTotalSymbols(),
      skippedLarge: this.skippedLargeCount,
      skippedUnsupported: this.skippedUnsupportedCount,
      byLanguage,
    };
  }

  private getTotalSymbols(): number {
    let count = 0;
    for (const symbols of this.symbolMap.values()) {
      count += symbols.length;
    }
    return count;
  }

  getRootPath(): string {
    return this.rootPath;
  }

  // ─── Incremental cache ────────────────────────────────────────────────────

  private getCachePath(rootPath: string): string {
    const hash = crypto.createHash('md5').update(rootPath).digest('hex');
    const cacheDir = path.join(rootPath, RepositoryIndexer.CACHE_DIR);
    return path.join(cacheDir, `index-${hash}.json`);
  }

  /**
   * Walk the file tree and collect current mtime for each source file.
   * This is cheap (no file reads) and used to detect changes incrementally.
   */
  private async getCurrentFileMtimes(rootPath: string): Promise<Map<string, number>> {
    const mtimes = new Map<string, number>();

    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      const subdirs: string[] = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;

        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(rootPath, fullPath);

        if (this.shouldIgnore(relPath)) continue;

        if (entry.isDirectory()) {
          subdirs.push(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name);
          const extLower = ext.toLowerCase();
          if (
            RepositoryIndexer.SUPPORTED_EXTENSIONS.has(ext) ||
            RepositoryIndexer.SUPPORTED_EXTENSIONS.has(extLower)
          ) {
            try {
              const stat = await fs.stat(fullPath);
              mtimes.set(relPath, stat.mtimeMs);
            } catch {
              // skip unreadable files
            }
          }
        }
      }

      await Promise.all(subdirs.map(walk));
    };

    await walk(rootPath);
    return mtimes;
  }

  private async loadFromCache(rootPath: string): Promise<boolean> {
    try {
      const cachePath = this.getCachePath(rootPath);
      const cacheData = await fs.readFile(cachePath, 'utf-8');
      const cache = JSON.parse(cacheData);

      if (cache.version !== RepositoryIndexer.CACHE_VERSION) {
        console.error('Cache version mismatch, re-indexing...');
        return false;
      }

      if (cache.metadata.rootPath !== rootPath) {
        console.error('Cache path mismatch, re-indexing...');
        return false;
      }

      // Get current file mtimes for incremental comparison
      console.error('Checking cache freshness...');
      const currentMtimes = await this.getCurrentFileMtimes(rootPath);

      const cachedFiles = cache.files as Record<string, CacheEntry>;
      const toReindex: string[] = [];
      let deletedCount = 0;
      let restoredCount = 0;

      this.index.clear();
      this.symbolMap.clear();

      // Restore unchanged files from cache
      for (const [relPath, entry] of Object.entries(cachedFiles)) {
        const currentMtime = currentMtimes.get(relPath);

        if (currentMtime === undefined) {
          // File was deleted
          deletedCount++;
          continue;
        }

        if (currentMtime !== entry.lastModified) {
          // File was modified — queue for re-indexing
          toReindex.push(path.join(rootPath, relPath));
          continue;
        }

        // File unchanged — restore from cache
        this.index.set(relPath, entry.fileIndex);
        for (const symbol of entry.fileIndex.symbols) {
          if (!this.symbolMap.has(symbol.name)) {
            this.symbolMap.set(symbol.name, []);
          }
          this.symbolMap.get(symbol.name)!.push(symbol);
        }
        restoredCount++;
      }

      // Find new files not in cache
      for (const [relPath] of currentMtimes) {
        if (!cachedFiles[relPath]) {
          toReindex.push(path.join(rootPath, relPath));
        }
      }

      if (toReindex.length === 0 && deletedCount === 0) {
        // Fully up-to-date
        this.rootPath = rootPath;
        return true;
      }

      // Apply incremental updates
      const newCount = toReindex.filter(f => !cachedFiles[path.relative(rootPath, f)]).length;
      const changedCount = toReindex.length - newCount;
      console.error(
        `Incremental update: ${changedCount} changed, ${newCount} new, ${deletedCount} deleted files`
      );

      if (toReindex.length > 0) {
        await this.indexFilesParallel(toReindex);
      }

      this.rootPath = rootPath;

      // Persist updated cache
      await this.saveToCache(rootPath);
      return true;
    } catch {
      return false;
    }
  }

  private async saveToCache(rootPath: string): Promise<void> {
    try {
      const cachePath = this.getCachePath(rootPath);
      const cacheDir = path.dirname(cachePath);
      await fs.mkdir(cacheDir, { recursive: true });

      // Build files map with current mtimes
      const files: Record<string, CacheEntry> = {};
      const statPromises = Array.from(this.index.entries()).map(async ([relPath, fileIndex]) => {
        const fullPath = path.join(rootPath, relPath);
        try {
          const stat = await fs.stat(fullPath);
          files[relPath] = { lastModified: stat.mtimeMs, fileIndex };
        } catch {
          files[relPath] = { lastModified: 0, fileIndex };
        }
      });
      await Promise.all(statPromises);

      const metadata: CacheMetadata = {
        version: RepositoryIndexer.CACHE_VERSION,
        rootPath,
        indexedAt: Date.now(),
        fileCount: this.index.size,
        symbolCount: this.getTotalSymbols(),
      };

      const cacheObj = {
        version: RepositoryIndexer.CACHE_VERSION,
        metadata,
        files,
      };

      await fs.writeFile(cachePath, JSON.stringify(cacheObj));
      console.error(`Cache saved (${Object.keys(files).length} files)`);
    } catch (error) {
      console.error('Failed to save cache:', error);
    }
  }

  async clearCache(rootPath: string): Promise<void> {
    try {
      const cachePath = this.getCachePath(rootPath);
      await fs.unlink(cachePath);
      console.error('Cache cleared');
    } catch {
      // Cache file doesn't exist or can't be deleted
    }
  }
}
