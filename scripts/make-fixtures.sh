#!/usr/bin/env bash
# Generates the media the tests (and `make dev`) serve: a 10 s clip repackaged as plain/encrypted
# TS-HLS, fMP4-HLS with demuxed audio, multi-quality masters, several DASH addressing styles, plus
# hand-written DRM / live / broken / empty manifests. Needs ffmpeg with libx264 + aac, and ffprobe.
#   usage: scripts/make-fixtures.sh [output dir]      (default: test/fixtures/media)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$ROOT/test/fixtures/media}"
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac   # the script cd's around, so keep it absolute

for tool in ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "$tool not found – run 'make system-deps'" >&2; exit 1; }
done
ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libx264 || { echo "this ffmpeg has no libx264 encoder" >&2; exit 1; }

rm -rf "$OUT"
mkdir -p "$OUT/protected"/{ts,enc,fmp4,q360,q180,slow,hls_html}
cd "$OUT/protected"
ff() { ffmpeg -v error -y "$@"; }

echo "• source clip"
ff -f lavfi -i testsrc2=size=640x360:rate=25 -f lavfi -i sine=frequency=440:sample_rate=44100 -t 10 \
  -c:v libx264 -preset veryfast -g 50 -pix_fmt yuv420p -c:a aac -b:a 96k -movflags +faststart src.mp4

echo "• HLS: plain TS, AES-128, fMP4 + demuxed audio, two qualities"
ff -i src.mp4 -c copy -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename 'ts/seg%03d.ts' ts/index.m3u8
head -c 16 /dev/urandom > enc/enc.key
printf 'enc.key\nenc/enc.key\n' > keyinfo.txt
ff -i src.mp4 -c copy -f hls -hls_time 2 -hls_playlist_type vod -hls_key_info_file keyinfo.txt -hls_segment_filename 'enc/seg%03d.ts' enc/index.m3u8
ff -i src.mp4 -map 0:v -map 0:a -c copy -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_type fmp4 \
  -master_pl_name master.m3u8 -var_stream_map "v:0,agroup:aud a:0,agroup:aud,name:audio,default:yes" \
  -hls_segment_filename 'fmp4/s_%v_%03d.m4s' 'fmp4/s_%v.m3u8'
ff -i src.mp4 -vf scale=640:360 -c:v libx264 -preset veryfast -g 50 -c:a aac -b:a 64k -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename 'q360/seg%03d.ts' q360/index.m3u8
ff -i src.mp4 -vf scale=320:180 -c:v libx264 -preset veryfast -g 50 -c:a aac -b:a 64k -f hls -hls_time 2 -hls_playlist_type vod -hls_segment_filename 'q180/seg%03d.ts' q180/index.m3u8
cat > multi.m3u8 <<'M'
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x180,CODECS="avc1.42c01e,mp4a.40.2"
q180/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"
q360/index.m3u8
M

echo "• DASH: timeline, \$Number\$, SegmentList, single file, two qualities"
SETS='id=0,streams=v id=1,streams=a'
dash() { # dir, extra ffmpeg args…
  local dir=$1; shift; mkdir -p "$dir"
  (cd "$dir" && ff -i ../src.mp4 "$@" -f dash -seg_duration 2 -adaptation_sets "$SETS" manifest.mpd)
}
dash dash_tl     -map 0:v -map 0:a -c copy -use_template 1 -use_timeline 1
dash dash_num    -map 0:v -map 0:a -c copy -use_template 1 -use_timeline 0
dash dash_list   -map 0:v -map 0:a -c copy -use_template 0 -use_timeline 0
dash dash_single -map 0:v -map 0:a -c copy -single_file 1
dash dash_multi  -map 0:v -map 0:v -map 0:a -c:v libx264 -preset veryfast -g 50 -keyint_min 50 -sc_threshold 0 \
  -s:v:0 640x360 -b:v:0 800k -s:v:1 320x180 -b:v:1 200k -c:a aac -b:a 64k -use_template 1 -use_timeline 1

if ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libvpx-vp9 && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libopus; then
  echo "• WebM (VP9 + Opus) for the MediaSource capture tests"
  mkdir -p mse_webm
  ff -i src.mp4 -an -c:v libvpx-vp9 -b:v 300k -deadline realtime -cpu-used 8 -g 50 -f webm -dash 1 mse_webm/video.webm
  ff -i src.mp4 -vn -c:a libopus -b:a 48k -f webm -dash 1 mse_webm/audio.webm
else
  echo "• (no libvpx/libopus in this ffmpeg: skipping the WebM fixtures – those capture tests are skipped)"
fi

echo "• hand-written playlists: DRM, live, broken, empty, slow, segments that are web pages"
cat > drm.m3u8 <<'M'
#EXTM3U
#EXT-X-VERSION:5
#EXT-X-TARGETDURATION:2
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://some-key-id",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXTINF:2.0,
ts/seg000.ts
#EXT-X-ENDLIST
M
cat > live.m3u8 <<'M'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:100
#EXTINF:2.0,
ts/seg000.ts
#EXTINF:2.0,
ts/seg001.ts
M
cat > broken.m3u8 <<'M'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:2.0,
ts/seg000.ts
#EXTINF:2.0,
ts/gone.ts
#EXT-X-ENDLIST
M
cat > hls_html/index.m3u8 <<'M'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:2.0,
seg0.ts
#EXTINF:2.0,
seg1.ts
#EXT-X-ENDLIST
M
cp ts/index.m3u8 slow/index.m3u8   # the test server answers /protected/slow/*.ts from ts/ after a delay
printf '%s' '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S"><Period/></MPD>' > manifest.mpd
cat > dash_drm.mpd <<'M'
<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="v" bandwidth="800000" width="640" height="360" codecs="avc1.64001e">
        <SegmentTemplate timescale="1" duration="2" media="dash_tl/chunk-stream0-$Number%05d$.m4s" initialization="dash_tl/init-stream0.m4s" startNumber="1"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
M

touch "$OUT/.stamp"
echo "fixtures ready in $OUT ($(find "$OUT" -type f | wc -l | tr -d ' ') files)"
