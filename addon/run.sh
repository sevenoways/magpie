#!/usr/bin/with-contenv bashio
# shellcheck shell=bash
#
# Bridge between the Supervisor's idea of configuration (options.json, a
# service record for the broker) and Magpie's (one YAML file plus a local
# override file for the secrets).
set -euo pipefail

CONFIG_DIR="/addon_config"
CONFIG_FILE="${CONFIG_DIR}/config.yaml"
LOCAL_FILE="${CONFIG_DIR}/config.local.yaml"

DATA_DIR="$(bashio::config 'data_dir')"
LOG_LEVEL="$(bashio::config 'log_level')"

mkdir -p "${CONFIG_DIR}" "${DATA_DIR}"

# Magpie writes its own starter config when the file is missing, so there is
# nothing to copy here — just say where it will appear.
if ! bashio::fs.file_exists "${CONFIG_FILE}"; then
  bashio::log.notice "No config yet. Magpie will write a starter file to ${CONFIG_FILE}."
  bashio::log.notice "Add your cameras to it (the File editor add-on can reach it) and restart."
fi

# The broker, if the Supervisor has one and the override file does not exist
# yet. bashio::services.available prints "Got unexpected response from the
# API: Service not enabled" at ERROR level when there is simply no broker,
# which is a normal state and not an error, so its output is discarded and
# only its exit code is used. Written once and never touched again: it is an ordinary file after
# this, and silently rewriting a file the user has since edited would be worse
# than making them fill in three lines.
if bashio::fs.file_exists "${LOCAL_FILE}"; then
  bashio::log.info "Using the existing ${LOCAL_FILE} for credentials."
elif bashio::services.available "mqtt" >/dev/null 2>&1; then
  bashio::log.info "Found a Home Assistant MQTT service; writing ${LOCAL_FILE}."
  {
    echo "# Written once by the Magpie add-on from the Supervisor's MQTT service."
    echo "# It is yours now: edit it freely, and put camera passwords here"
    echo "# too rather than in config.yaml."
    echo "plugins:"
    echo "  mqtt-ha:"
    echo "    url: mqtt://$(bashio::services 'mqtt' 'host'):$(bashio::services 'mqtt' 'port')"
    echo "    username: $(bashio::services 'mqtt' 'username')"
    echo "    password: $(bashio::services 'mqtt' 'password')"
  } > "${LOCAL_FILE}"
else
  bashio::log.info "No MQTT service configured; Magpie will run without the Home Assistant bridge."
fi

# The same broker, exported every start rather than written once.
#
# The block above writes config.local.yaml only when that file is absent,
# and on any install with a camera password in it the file is already
# there — so a broker added to Home Assistant afterwards would never be
# noticed, and this one was. These are read fresh each start instead.
# Magpie uses them only to fill a gap: anything set in the config files
# still wins.
if bashio::services.available "mqtt" >/dev/null 2>&1; then
  MAGPIE_MQTT_URL="mqtt://$(bashio::services 'mqtt' 'host'):$(bashio::services 'mqtt' 'port')"
  export MAGPIE_MQTT_URL
  MAGPIE_MQTT_USERNAME="$(bashio::services 'mqtt' 'username')"
  export MAGPIE_MQTT_USERNAME
  MAGPIE_MQTT_PASSWORD="$(bashio::services 'mqtt' 'password')"
  export MAGPIE_MQTT_PASSWORD
fi

# Ingress talks to a fixed port, so this wins over whatever the YAML says.
# Letting a config edit break the panel would be a nasty way to learn that.
export MAGPIE_PORT=8099
export MAGPIE_DATA_DIR="${DATA_DIR}"
export MAGPIE_CONFIG="${CONFIG_FILE}"
export MAGPIE_LOG_LEVEL="${LOG_LEVEL}"
# /data is the app's own persistent volume: local disk, always present, and
# backed up with the app. The database goes there whatever data_dir is set to,
# so pointing footage at a NAS cannot put SQLite on a network share.
export MAGPIE_DB_DIR=/data
export MAGPIE_RETAIN_EVENT_DAYS="$(bashio::config 'retain_event_days')"
export MAGPIE_FACE_RECOGNITION="$(bashio::config 'face_recognition')"
export MAGPIE_PLATE_READING="$(bashio::config 'plate_reading')"
export MAGPIE_MAX_UNKNOWN="$(bashio::config 'max_unknown')"
export MAGPIE_FACE_MIN_SCORE="$(bashio::config 'face_min_score')"
export MAGPIE_WARM_FRAMES="$(bashio::config 'warm_frames')"
export MAGPIE_OWN_DETECTION="$(bashio::config 'own_detection')"
export MAGPIE_CAMERA_DETECTIONS="$(bashio::config 'camera_detections')"
export MAGPIE_CAMERA_SENSORS="$(bashio::config 'camera_sensors')"
export MAGPIE_FLOODLIGHTS="$(bashio::config 'floodlights')"
export MAGPIE_FLOODLIGHT_SECONDS="$(bashio::config 'floodlight_seconds')"
export MAGPIE_FLOODLIGHT_COOLDOWN="$(bashio::config 'floodlight_cooldown_seconds')"
export MAGPIE_NOTIFICATION_SNAPSHOTS="$(bashio::config 'notification_snapshots')"
export MAGPIE_RECORDING="$(bashio::config 'recording')"
export MAGPIE_RECORDING_DIR="$(bashio::config 'recording_dir')"
export MAGPIE_RECORDING_RETAIN_DAYS="$(bashio::config 'recording_retain_days')"
export MAGPIE_RECORDING_MIN_FREE_GB="$(bashio::config 'recording_min_free_gb')"
export MAGPIE_DEBUG_FACE_CROPS="$(bashio::config 'debug_face_crops')"

cd /app

# Give V8 a budget, because by default it takes its cue from the size of the
# machine and ignores everything else running on it.
#
# On a 4 GB Raspberry Pi, Node will let the old space grow towards 2 GB before
# it collects seriously. The detection pipeline produces megabytes of
# short-lived tensors a second, so it did exactly that: resident memory reached
# 1.9 GB, the kernel's out-of-memory killer chose the biggest process on the
# box, and the Supervisor restarted Magpie. The add-on log said only "Killed".
# Told how much it may use, V8 collects within it and the figure stays flat.
HEAP_MB="$(node /app/scripts/heap-budget.mjs "$(bashio::config 'heap_mb')" 2>/dev/null || echo 384)"

# Room for slow storage.
#
# Node runs every filesystem call on libuv's thread pool, four threads by
# default, and footage here lives on whatever the user mounted — frequently a
# NAS, where a single stat can take a hundred times what it costs on the SD
# card. Four threads are enough to be filled by one directory walk over SMB,
# and while they are full every other file read in the process waits, however
# local the file. Sixteen is not a fix for doing too much I/O — that belongs in
# the code, and the recorder no longer walks every segment — but it keeps one
# slow share from being able to stall everything else.
export UV_THREADPOOL_SIZE=16

bashio::log.info "Starting Magpie (data in ${DATA_DIR}, config ${CONFIG_FILE}, heap ${HEAP_MB}MB)"
exec node --enable-source-maps --max-old-space-size="${HEAP_MB}" packages/core/dist/main.js
