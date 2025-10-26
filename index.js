#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { spawn, exec } from "child_process";
import { promisify } from "util";
import { writeFile, stat, access, mkdir } from "fs/promises";
import { constants } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const execAsync = promisify(exec);

// Configuration from environment variables
const MAX_OUTPUT_SIZE = parseInt(process.env.POWERSHELL_MCP_MAX_OUTPUT_SIZE || '51200', 10);
const DEFAULT_SHELL = process.env.POWERSHELL_MCP_DEFAULT_SHELL || 'pwsh'; // 'pwsh' or 'powershell'
const PWSH_PATH = process.env.POWERSHELL_MCP_PWSH_PATH || 'pwsh.exe';
const POWERSHELL_PATH = process.env.POWERSHELL_MCP_POWERSHELL_PATH || 'powershell.exe';

// Temporary directory validation
async function validateTempDir(dirPath) {
  try {
    const stats = await stat(dirPath);
    if (!stats.isDirectory()) {
      console.error(`POWERSHELL_MCP_TEMP_DIR is not a directory: ${dirPath}`);
      return false;
    }
    await access(dirPath, constants.W_OK);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      try {
        await mkdir(dirPath, { recursive: true });
        return true;
      } catch (mkdirError) {
        console.error(`Failed to create POWERSHELL_MCP_TEMP_DIR: ${dirPath}`, mkdirError);
        return false;
      }
    }
    console.error(`Cannot access POWERSHELL_MCP_TEMP_DIR: ${dirPath}`, error);
    return false;
  }
}

// MCP temporary directory setup
let TEMP_DIR = tmpdir();
const customTempDir = process.env.POWERSHELL_MCP_TEMP_DIR;
if (customTempDir) {
  validateTempDir(customTempDir).then(isValid => {
    if (isValid) {
      TEMP_DIR = customTempDir;
      console.error(`Using custom temp directory: ${TEMP_DIR}`);
    } else {
      console.error(`Falling back to system temp directory: ${TEMP_DIR}`);
    }
  });
}

// Detect available PowerShell versions
async function detectPowerShell() {
  const versions = {
    pwsh: false,
    powershell: false
  };

  try {
    await execAsync(`${PWSH_PATH} -Command "$PSVersionTable.PSVersion.Major"`);
    versions.pwsh = true;
  } catch (e) {
    // pwsh not available
  }

  try {
    await execAsync(`${POWERSHELL_PATH} -Command "$PSVersionTable.PSVersion.Major"`);
    versions.powershell = true;
  } catch (e) {
    // powershell not available
  }

  return versions;
}

// Get the appropriate PowerShell executable
function getPowerShellPath(useLegacy = false) {
  if (useLegacy) {
    return POWERSHELL_PATH;
  }
  return DEFAULT_SHELL === 'pwsh' ? PWSH_PATH : POWERSHELL_PATH;
}

const server = new Server(
  {
    name: "powershell-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Background processes storage
const backgroundProcesses = new Map();

// Output size limiting with file saving
async function truncateOutput(output, maxSize = MAX_OUTPUT_SIZE, prefix = 'output') {
  if (output.length <= maxSize) {
    return { content: output, filePath: null, overflow: false, originalSize: output.length };
  }
  
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `powershell-mcp-${prefix}-${timestamp}.txt`;
  const filePath = join(TEMP_DIR, filename);
  
  try {
    await writeFile(filePath, output, 'utf8');
    const truncated = output.substring(0, maxSize);
    const message = `\n\n[Output truncated - exceeded ${maxSize} bytes limit]\n[Full output saved to: ${filePath}]`;
    return { 
      content: truncated + message, 
      filePath, 
      overflow: true, 
      originalSize: output.length,
      truncatedSize: maxSize
    };
  } catch (error) {
    console.error(`Failed to save to ${filePath}:`, error);
    
    if (TEMP_DIR !== tmpdir()) {
      const fallbackPath = join(tmpdir(), filename);
      try {
        await writeFile(fallbackPath, output, 'utf8');
        const truncated = output.substring(0, maxSize);
        const message = `\n\n[Output truncated - exceeded ${maxSize} bytes limit]\n[Full output saved to: ${fallbackPath}]`;
        return { 
          content: truncated + message, 
          filePath: fallbackPath, 
          overflow: true, 
          originalSize: output.length,
          truncatedSize: maxSize
        };
      } catch (fallbackError) {
        console.error(`Failed to save to fallback path ${fallbackPath}:`, fallbackError);
      }
    }
    
    const truncated = output.substring(0, maxSize);
    return { 
      content: truncated + "\n\n[Output truncated - exceeded size limit, failed to save full output]", 
      filePath: null, 
      overflow: true, 
      originalSize: output.length,
      truncatedSize: maxSize
    };
  }
}

// Tool list handler
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "run",
      description: "Execute a PowerShell command and return output. Defaults to PowerShell 7 (pwsh.exe) but can use Windows PowerShell 5.1 (powershell.exe) if specified.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "PowerShell command to execute",
          },
          cwd: {
            type: "string",
            description: "Working directory (optional)",
          },
          timeout: {
            type: "number",
            description: "Timeout in milliseconds (default: 30000)",
          },
          useLegacy: {
            type: "boolean",
            description: "Use Windows PowerShell 5.1 instead of PowerShell 7 (default: false)",
          },
          asJson: {
            type: "boolean",
            description: "Parse output as JSON if possible (default: false)",
          },
        },
        required: ["command"],
      },
    },
    {
      name: "run_script",
      description: "Execute a PowerShell script file (.ps1)",
      inputSchema: {
        type: "object",
        properties: {
          scriptPath: {
            type: "string",
            description: "Path to the .ps1 script file",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Arguments to pass to the script (optional)",
          },
          cwd: {
            type: "string",
            description: "Working directory (optional)",
          },
          timeout: {
            type: "number",
            description: "Timeout in milliseconds (default: 30000)",
          },
          useLegacy: {
            type: "boolean",
            description: "Use Windows PowerShell 5.1 instead of PowerShell 7 (default: false)",
          },
        },
        required: ["scriptPath"],
      },
    },
    {
      name: "get_version",
      description: "Get PowerShell version information for both pwsh.exe and powershell.exe",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "run_background",
      description: "Run a PowerShell command in background",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "PowerShell command to run in background",
          },
          name: {
            type: "string",
            description: "Unique name for this background process",
          },
          cwd: {
            type: "string",
            description: "Working directory (optional)",
          },
          useLegacy: {
            type: "boolean",
            description: "Use Windows PowerShell 5.1 instead of PowerShell 7 (default: false)",
          },
        },
        required: ["command", "name"],
      },
    },
    {
      name: "kill_background",
      description: "Kill a background process by name",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Name of the background process to kill",
          },
        },
        required: ["name"],
      },
    },
    {
      name: "list_background",
      description: "List all running background processes",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
  ],
}));

// Tool execution handler
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  switch (name) {
    case "run": {
      const { command, cwd, timeout = 30000, useLegacy = false, asJson = false } = args;

      try {
        const psPath = getPowerShellPath(useLegacy);
        const psCommand = `${psPath} -NoProfile -NonInteractive -Command "${command.replace(/"/g, '`"')}"`;
        
        const options = {
          cwd,
          timeout,
          maxBuffer: 10 * 1024 * 1024, // 10MB
        };

        const { stdout, stderr } = await execAsync(psCommand, options);

        // Try to parse as JSON if requested
        let parsedOutput = null;
        if (asJson && stdout) {
          try {
            parsedOutput = JSON.parse(stdout);
          } catch (e) {
            // Not valid JSON, ignore
          }
        }

        const stdoutResult = await truncateOutput(stdout.toString(), MAX_OUTPUT_SIZE, 'stdout');
        const stderrResult = await truncateOutput(stderr.toString(), MAX_OUTPUT_SIZE, 'stderr');

        const overflowInfo = {};
        if (stdoutResult.overflow || stderrResult.overflow) {
          overflowInfo.overflow = true;
          overflowInfo.details = {};
          
          if (stdoutResult.overflow) {
            overflowInfo.details.stdout = {
              originalSize: stdoutResult.originalSize,
              truncatedSize: stdoutResult.truncatedSize,
              filePath: stdoutResult.filePath
            };
          }
          
          if (stderrResult.overflow) {
            overflowInfo.details.stderr = {
              originalSize: stderrResult.originalSize,
              truncatedSize: stderrResult.truncatedSize,
              filePath: stderrResult.filePath
            };
          }
        }

        const responseData = {
          success: true,
          stdout: stdoutResult.content,
          stderr: stderrResult.content,
          command,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
          parsedOutput,
          ...overflowInfo
        };

        const fullOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(fullOutput, MAX_OUTPUT_SIZE, 'combined');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      } catch (error) {
        const stdoutResult = error.stdout ? await truncateOutput(error.stdout.toString(), MAX_OUTPUT_SIZE, 'stdout-error') : { content: "", filePath: null, overflow: false };
        const stderrResult = error.stderr ? await truncateOutput(error.stderr.toString(), MAX_OUTPUT_SIZE, 'stderr-error') : { content: "", filePath: null, overflow: false };

        const overflowInfo = {};
        if (stdoutResult.overflow || stderrResult.overflow) {
          overflowInfo.overflow = true;
          overflowInfo.details = {};
          
          if (stdoutResult.overflow) {
            overflowInfo.details.stdout = {
              originalSize: stdoutResult.originalSize,
              truncatedSize: stdoutResult.truncatedSize,
              filePath: stdoutResult.filePath
            };
          }
          
          if (stderrResult.overflow) {
            overflowInfo.details.stderr = {
              originalSize: stderrResult.originalSize,
              truncatedSize: stderrResult.truncatedSize,
              filePath: stderrResult.filePath
            };
          }
        }

        const responseData = {
          success: false,
          error: error.message,
          stdout: stdoutResult.content,
          stderr: stderrResult.content,
          code: error.code,
          signal: error.signal,
          command,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
          ...overflowInfo
        };

        const errorOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(errorOutput, MAX_OUTPUT_SIZE, 'error-combined');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      }
    }

    case "run_script": {
      const { scriptPath, args: scriptArgs = [], cwd, timeout = 30000, useLegacy = false } = args;

      try {
        const psPath = getPowerShellPath(useLegacy);
        const argsString = scriptArgs.map(arg => `"${arg.replace(/"/g, '`"')}"`).join(' ');
        const psCommand = `${psPath} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}" ${argsString}`;
        
        const options = {
          cwd,
          timeout,
          maxBuffer: 10 * 1024 * 1024,
        };

        const { stdout, stderr } = await execAsync(psCommand, options);

        const stdoutResult = await truncateOutput(stdout.toString(), MAX_OUTPUT_SIZE, 'stdout');
        const stderrResult = await truncateOutput(stderr.toString(), MAX_OUTPUT_SIZE, 'stderr');

        const overflowInfo = {};
        if (stdoutResult.overflow || stderrResult.overflow) {
          overflowInfo.overflow = true;
          overflowInfo.details = {};
          
          if (stdoutResult.overflow) {
            overflowInfo.details.stdout = {
              originalSize: stdoutResult.originalSize,
              truncatedSize: stdoutResult.truncatedSize,
              filePath: stdoutResult.filePath
            };
          }
          
          if (stderrResult.overflow) {
            overflowInfo.details.stderr = {
              originalSize: stderrResult.originalSize,
              truncatedSize: stderrResult.truncatedSize,
              filePath: stderrResult.filePath
            };
          }
        }

        const responseData = {
          success: true,
          stdout: stdoutResult.content,
          stderr: stderrResult.content,
          scriptPath,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
          ...overflowInfo
        };

        const fullOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(fullOutput, MAX_OUTPUT_SIZE, 'combined');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      } catch (error) {
        const stdoutResult = error.stdout ? await truncateOutput(error.stdout.toString(), MAX_OUTPUT_SIZE, 'stdout-error') : { content: "", filePath: null, overflow: false };
        const stderrResult = error.stderr ? await truncateOutput(error.stderr.toString(), MAX_OUTPUT_SIZE, 'stderr-error') : { content: "", filePath: null, overflow: false };

        const overflowInfo = {};
        if (stdoutResult.overflow || stderrResult.overflow) {
          overflowInfo.overflow = true;
          overflowInfo.details = {};
          
          if (stdoutResult.overflow) {
            overflowInfo.details.stdout = {
              originalSize: stdoutResult.originalSize,
              truncatedSize: stdoutResult.truncatedSize,
              filePath: stdoutResult.filePath
            };
          }
          
          if (stderrResult.overflow) {
            overflowInfo.details.stderr = {
              originalSize: stderrResult.originalSize,
              truncatedSize: stderrResult.truncatedSize,
              filePath: stderrResult.filePath
            };
          }
        }

        const responseData = {
          success: false,
          error: error.message,
          stdout: stdoutResult.content,
          stderr: stderrResult.content,
          code: error.code,
          signal: error.signal,
          scriptPath,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
          ...overflowInfo
        };

        const errorOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(errorOutput, MAX_OUTPUT_SIZE, 'error-combined');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      }
    }

    case "get_version": {
      try {
        const versions = await detectPowerShell();
        let pwshVersion = null;
        let powershellVersion = null;

        if (versions.pwsh) {
          try {
            const { stdout } = await execAsync(`${PWSH_PATH} -NoProfile -Command "$PSVersionTable | ConvertTo-Json"`);
            pwshVersion = JSON.parse(stdout);
          } catch (e) {
            pwshVersion = { error: "Failed to get version info" };
          }
        }

        if (versions.powershell) {
          try {
            const { stdout } = await execAsync(`${POWERSHELL_PATH} -NoProfile -Command "$PSVersionTable | ConvertTo-Json"`);
            powershellVersion = JSON.parse(stdout);
          } catch (e) {
            powershellVersion = { error: "Failed to get version info" };
          }
        }

        const responseData = {
          success: true,
          available: versions,
          defaultShell: DEFAULT_SHELL,
          pwshPath: PWSH_PATH,
          powershellPath: POWERSHELL_PATH,
          versions: {
            "PowerShell 7": pwshVersion,
            "PowerShell 5.1": powershellVersion,
          },
        };

        const fullOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(fullOutput, MAX_OUTPUT_SIZE, 'version');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      } catch (error) {
        const responseData = {
          success: false,
          error: error.message,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(responseData, null, 2),
            },
          ],
        };
      }
    }

    case "run_background": {
      const { command, name: processName, cwd, useLegacy = false } = args;

      if (backgroundProcesses.has(processName)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  success: false,
                  error: `Process '${processName}' is already running`,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      try {
        const psPath = getPowerShellPath(useLegacy);
        const child = spawn(psPath, ['-NoProfile', '-NonInteractive', '-Command', command], {
          cwd,
          detached: false,
          stdio: ["ignore", "pipe", "pipe"],
        });

        const processInfo = {
          pid: child.pid,
          command,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
          startTime: new Date().toISOString(),
          output: [],
          errors: [],
          totalOutputSize: 0,
          totalErrorSize: 0,
          outputOverflow: false,
          errorOverflow: false,
          outputFilePath: null,
          errorFilePath: null,
        };

        child.stdout.on("data", (data) => {
          const chunk = data.toString();
          processInfo.output.push(chunk);
          processInfo.totalOutputSize += chunk.length;
          
          if (processInfo.totalOutputSize > MAX_OUTPUT_SIZE && !processInfo.outputOverflow) {
            processInfo.outputOverflow = true;
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filename = `powershell-mcp-background-${processName}-stdout-${timestamp}.txt`;
            processInfo.outputFilePath = join(TEMP_DIR, filename);
          }

          if (processInfo.output.length > 100) {
            processInfo.output.shift();
          }
        });

        child.stderr.on("data", (data) => {
          const chunk = data.toString();
          processInfo.errors.push(chunk);
          processInfo.totalErrorSize += chunk.length;
          
          if (processInfo.totalErrorSize > MAX_OUTPUT_SIZE && !processInfo.errorOverflow) {
            processInfo.errorOverflow = true;
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filename = `powershell-mcp-background-${processName}-stderr-${timestamp}.txt`;
            processInfo.errorFilePath = join(TEMP_DIR, filename);
          }

          if (processInfo.errors.length > 100) {
            processInfo.errors.shift();
          }
        });

        child.on("exit", async (code, signal) => {
          processInfo.exitCode = code;
          processInfo.exitSignal = signal;
          processInfo.endTime = new Date().toISOString();
          
          if (processInfo.outputOverflow && processInfo.outputFilePath) {
            try {
              await writeFile(processInfo.outputFilePath, processInfo.output.join(''), 'utf8');
            } catch (e) {
              // Ignore file save errors
            }
          }
          
          if (processInfo.errorOverflow && processInfo.errorFilePath) {
            try {
              await writeFile(processInfo.errorFilePath, processInfo.errors.join(''), 'utf8');
            } catch (e) {
              // Ignore file save errors
            }
          }
          
          backgroundProcesses.delete(processName);
        });

        child.on("error", (error) => {
          processInfo.error = error.message;
          backgroundProcesses.delete(processName);
        });

        backgroundProcesses.set(processName, { child, info: processInfo });

        const responseData = {
          success: true,
          name: processName,
          pid: child.pid,
          command,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
          message: `Started background process '${processName}' (PID: ${child.pid})`,
        };

        const fullOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(fullOutput, MAX_OUTPUT_SIZE, 'run-background-response');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      } catch (error) {
        const responseData = {
          success: false,
          error: error.message,
          command,
          shell: useLegacy ? 'PowerShell 5.1' : 'PowerShell 7',
        };

        const fullOutput = JSON.stringify(responseData, null, 2);
        const finalResult = await truncateOutput(fullOutput, MAX_OUTPUT_SIZE, 'run-background-error');

        return {
          content: [
            {
              type: "text",
              text: finalResult.content,
            },
          ],
        };
      }
    }

    case "kill_background": {
      const { name: processName } = args;

      const process = backgroundProcesses.get(processName);
      if (!process) {
        const responseData = {
          success: false,
          error: `No background process found with name '${processName}'`,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(responseData, null, 2),
            },
          ],
        };
      }

      try {
        process.child.kill("SIGTERM");
        backgroundProcesses.delete(processName);

        const responseData = {
          success: true,
          message: `Killed process '${processName}' (PID: ${process.info.pid})`,
          command: process.info.command,
          shell: process.info.shell,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(responseData, null, 2),
            },
          ],
        };
      } catch (error) {
        try {
          process.child.kill("SIGKILL");
          backgroundProcesses.delete(processName);
          
          const responseData = {
            success: true,
            message: `Force killed process '${processName}' (PID: ${process.info.pid})`,
            command: process.info.command,
            shell: process.info.shell,
          };

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(responseData, null, 2),
              },
            ],
          };
        } catch (killError) {
          const responseData = {
            success: false,
            error: killError.message,
            command: process.info.command,
            shell: process.info.shell,
          };

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(responseData, null, 2),
              },
            ],
          };
        }
      }
    }

    case "list_background": {
      const processes = Array.from(backgroundProcesses.entries()).map(
        ([name, { info }]) => {
          const processData = {
            name,
            pid: info.pid,
            command: info.command,
            shell: info.shell,
            startTime: info.startTime,
            running: !info.endTime,
            exitCode: info.exitCode,
            recentOutput: info.output.slice(-10).join("").substring(0, 1000),
            recentErrors: info.errors.slice(-10).join("").substring(0, 1000),
            outputSize: info.totalOutputSize,
            errorSize: info.totalErrorSize,
          };
          
          if (info.outputOverflow || info.errorOverflow) {
            processData.overflow = true;
            processData.overflowDetails = {};
            
            if (info.outputOverflow) {
              processData.overflowDetails.stdout = {
                filePath: info.outputFilePath,
                size: info.totalOutputSize
              };
            }
            
            if (info.errorOverflow) {
              processData.overflowDetails.stderr = {
                filePath: info.errorFilePath,
                size: info.totalErrorSize
              };
            }
          }
          
          return processData;
        }
      );

      const responseData = {
        success: true,
        count: processes.length,
        defaultShell: DEFAULT_SHELL,
        processes,
      };

      const fullOutput = JSON.stringify(responseData, null, 2);
      const finalResult = await truncateOutput(fullOutput, MAX_OUTPUT_SIZE, 'list-background-response');

      return {
        content: [
          {
            type: "text",
            text: finalResult.content,
          },
        ],
      };
    }

    default:
      const errorResponse = {
        success: false,
        error: `Unknown tool: ${name}`,
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(errorResponse, null, 2),
          },
        ],
      };
  }
});

// Server startup
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  
  const versions = await detectPowerShell();
  console.error("PowerShell MCP Server started successfully");
  console.error(`Available shells: pwsh=${versions.pwsh}, powershell=${versions.powershell}`);
  console.error(`Default shell: ${DEFAULT_SHELL}`);
}

// Cleanup on shutdown
process.on("SIGINT", () => {
  console.error("Shutting down...");
  for (const [name, { child }] of backgroundProcesses) {
    try {
      child.kill("SIGTERM");
      console.error(`Killed background process: ${name}`);
    } catch (e) {
      // Ignore
    }
  }
  process.exit(0);
});

process.on("SIGTERM", () => {
  console.error("Received SIGTERM...");
  for (const [name, { child }] of backgroundProcesses) {
    try {
      child.kill("SIGTERM");
    } catch (e) {
      // Ignore
    }
  }
  process.exit(0);
});

main().catch((error) => {
  console.error("Server error:", error);
  process.exit(1);
});
