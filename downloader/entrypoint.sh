#!/bin/sh

while :
do
  node dist/main.js || true

  echo "Process exited. Restarting in 10 seconds..."
  sleep 10
done