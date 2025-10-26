# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2025-10-26

### Added
- Initial release of powershell-mcp
- Support for PowerShell 7+ (pwsh.exe) and Windows PowerShell 5.1 (powershell.exe)
- `run` tool for executing PowerShell commands
- `run_script` tool for executing .ps1 script files
- `get_version` tool for checking PowerShell versions
- `run_background` tool for running long-running processes
- `kill_background` tool for stopping background processes
- `list_background` tool for listing all background processes
- Automatic output truncation with file saving for large outputs
- Configurable defaults via environment variables
- JSON output parsing support
- Detailed error handling and reporting
- Automatic PowerShell version detection
- Support for custom working directories and timeouts

### Features
- Defaults to PowerShell 7 (pwsh.exe) with fallback to PowerShell 5.1
- Option to explicitly use legacy PowerShell for compatibility
- Background process management with output capture
- Comprehensive version information retrieval
- Smart output handling for large command results
