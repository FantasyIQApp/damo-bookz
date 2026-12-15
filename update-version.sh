#!/bin/sh
# Bump the app version so installed apps reload the newest code.
V=$(date +%s)
sed -i "s/const APPV='[0-9]*';/const APPV='$V';/" index.html
printf '{"v":"%s"}\n' "$V" > version.json
echo "version $V"
