#!/bin/bash
# Start virtual display
Xvfb :99 -screen 0 1280x720x24 -ac +extension GLX +render -noreset &
sleep 2
echo "Xvfb started on :99"

# Start node app
exec node l.js
