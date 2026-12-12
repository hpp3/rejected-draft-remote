@echo off
rem Starts the Rejected Draft Remote bridge in this window. Extra arguments are passed through,
rem for example: start-bridge.cmd --host 0.0.0.0
cd /d "%~dp0"
node server.mjs %*
