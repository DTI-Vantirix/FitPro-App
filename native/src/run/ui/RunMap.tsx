/** The maps: the live and summary map (planned route, track so far, the runner), the
 * small preview on a saved-route card, and the map a route is drawn on. The only file
 * that knows which map library is in use.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Constants from 'expo-constants';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { mileMarkers, thinPoints, type LatLng } from '../geo';
import { pointRole, previewRegion, summaryRegion, type PointRole, type Waypoint } from '../route-draft';
import { brand, colors } from '../../theme';
import { fonts } from '../../typography';

type Props = {
  /** Planned route line, when the run follows one. */
  route?: LatLng[];
  /** Where the runner has been. */
  track?: LatLng[];
  /** Follow the runner (live) or show everything (summary). */
  live: boolean;
  nextTurn?: LatLng | null;
  /** Summary only: the run's recorded miles, for a numbered marker at each whole mile. */
  distanceMi?: number;
  /** Summary only: false for a still picture that takes no touches. */
  interactive?: boolean;
};

/** Google Maps (Android) dark style in brand neutrals. Apple Maps uses userInterfaceStyle instead. */
const DARK_MAP_STYLE = [
  { elementType: 'geometry', stylers: [{ color: brand.graphite }] },
  { elementType: 'labels.text.fill', stylers: [{ color: brand.steel }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: brand.ink }] },
  { elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: brand.line }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: brand.ink }] },
];

const toCoord = (p: LatLng) => ({ latitude: p.lat, longitude: p.lng });

/** Apple Maps needs no key. Google Maps on Android does, and must not be created without
 * one, so until the build carries a key the map is replaced by a plain notice. */
export const MAP_AVAILABLE = Platform.OS !== 'android' || Constants.expoConfig?.extra?.androidMapsKeyPresent === true;

/** A finished run's line is drawn from at most this many points: plenty for a smooth line,
 * and far fewer than the 5000 a stored run can hold. */
const SUMMARY_LINE_POINTS = 600;

export function RunMap({ route = [], track = [], live, nextTurn, distanceMi, interactive = true }: Props) {
  const map = useRef<MapView>(null);
  const routeLine = useMemo(() => route.map(toCoord), [route]);
  // The live line keeps every point; a finished run's line is thinned for drawing.
  const trackLine = useMemo(() => (live ? track : thinPoints(track, SUMMARY_LINE_POINTS)).map(toCoord), [track, live]);
  const miles = useMemo(() => (live || distanceMi == null ? [] : mileMarkers(track, distanceMi)), [live, track, distanceMi]);
  const last = track.length ? track[track.length - 1] : null;
  const anchor = last ?? route[0] ?? null;
  const start = track[0] ?? route[0] ?? null;
  // A finished run opens on a window that already holds the whole route and line, so the
  // line is on screen from the first frame. Nothing moves the map afterwards: there is no
  // fitting call whose timing could leave it looking somewhere else. Read once, when the map
  // is created.
  const opened = useRef(live ? null : summaryRegion(route, track)).current;

  useEffect(() => {
    if (!live || !last) return;
    map.current?.animateCamera({ center: toCoord(last), zoom: 16 }, { duration: 600 });
  }, [live, last?.lat, last?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!MAP_AVAILABLE) {
    return <View style={[styles.map, styles.empty, styles.notice]}>
      <Text style={styles.noticeText}>{live
        ? `The map is not available in this Android build yet. Your run is still being recorded${route.length >= 2 ? ', and turns and "off route" still work' : ''}.`
        : 'The map is not available in this Android build yet.'}</Text>
    </View>;
  }
  if (!anchor) return <View style={[styles.map, styles.empty]} />;
  const still = !live && !interactive;
  return <MapView
    ref={map}
    style={styles.map}
    userInterfaceStyle="dark"
    customMapStyle={DARK_MAP_STYLE}
    showsUserLocation={live}
    showsCompass={false}
    toolbarEnabled={false}
    pitchEnabled={false}
    scrollEnabled={!still}
    zoomEnabled={!still}
    rotateEnabled={!still}
    initialRegion={opened ?? { ...toCoord(anchor), latitudeDelta: 0.008, longitudeDelta: 0.008 }}>
    {routeLine.length >= 2 && <Polyline coordinates={routeLine} strokeColor={colors.routePlanned} strokeWidth={4} lineJoin="round" lineCap="round" />}
    {trackLine.length >= 2 && <Polyline coordinates={trackLine} strokeColor={colors.accent} strokeWidth={5} lineJoin="round" lineCap="round" zIndex={1} />}
    {nextTurn && <Marker coordinate={toCoord(nextTurn)} pinColor={colors.accent} />}
    {miles.map((mark) => <Marker key={`mile-${mark.mile}`} coordinate={toCoord(mark)} anchor={{ x: 0.5, y: 0.5 }} tracksViewChanges={false} zIndex={2}
      accessibilityLabel={`Mile ${mark.mile}`}>
      <View style={styles.mileDot}><Text style={styles.mileText}>{mark.mile}</Text></View>
    </Marker>)}
    {start && <Marker coordinate={toCoord(start)} anchor={{ x: 0.5, y: 0.5 }} tracksViewChanges={false} zIndex={3}>
      <View style={styles.startDot} />
    </Marker>}
    {!live && last && track.length >= 2 && <Marker coordinate={toCoord(last)} anchor={{ x: 0.5, y: 0.5 }} tracksViewChanges={false} zIndex={3}>
      <View style={styles.finishDot} />
    </Marker>}
  </MapView>;
}

// ---- A finished run's map -----------------------------------------------------------------

/** The map on a run's summary: a still picture of the whole run that is one big button, and
 * the same map full screen, where it can be moved and zoomed. The small one takes no touches
 * of its own, so the page scrolls past it. */
export function SummaryMap({ route, track, distanceMi }: { route?: LatLng[]; track: LatLng[]; distanceMi: number }) {
  const [open, setOpen] = useState(false);
  const insets = useSafeAreaInsets();
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel="Open the map full screen" onPress={() => setOpen(true)}
      style={({ pressed }) => [styles.summary, pressed && styles.pressed]}>
      <View style={styles.fill} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <RunMap live={false} interactive={false} route={route} track={track} distanceMi={distanceMi} />
      </View>
      <View style={styles.expand} pointerEvents="none">
        <Text style={styles.expandText}>Full screen</Text>
      </View>
    </Pressable>
    <Modal visible={open} animationType="slide" presentationStyle="fullScreen" statusBarTranslucent onRequestClose={() => setOpen(false)}>
      <View style={styles.full}>
        {open && <RunMap live={false} route={route} track={track} distanceMi={distanceMi} />}
        <Pressable accessibilityRole="button" accessibilityLabel="Close the map" onPress={() => setOpen(false)} hitSlop={10}
          style={({ pressed }) => [styles.close, { top: insets.top + 12, right: insets.right + 16 }, pressed && styles.pressed]}>
          <Text style={styles.closeText}>Close</Text>
        </Pressable>
      </View>
    </Modal>
  </>;
}

// ---- Saved-route preview ------------------------------------------------------------------

/** A still picture of a route for a list card: no gestures, never moves. Android draws it in
 * lite mode (a bitmap, not a live map), so a list of them stays light. */
export function RoutePreviewMap({ path }: { path: LatLng[] }) {
  const region = useMemo(() => previewRegion(path), [path]);
  const line = useMemo(() => thinPoints(path, 200).map(toCoord), [path]);
  if (!MAP_AVAILABLE || !region || line.length < 2) return <View style={[styles.preview, styles.empty]} />;
  return <View style={styles.preview} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    <MapView
      style={StyleSheet.absoluteFill}
      liteMode
      userInterfaceStyle="dark"
      customMapStyle={DARK_MAP_STYLE}
      initialRegion={region}
      scrollEnabled={false}
      zoomEnabled={false}
      rotateEnabled={false}
      pitchEnabled={false}
      showsCompass={false}
      toolbarEnabled={false}>
      <Polyline coordinates={line} strokeColor={colors.accent} strokeWidth={4} lineJoin="round" lineCap="round" />
      <Marker coordinate={line[0]} anchor={{ x: 0.5, y: 0.5 }} tracksViewChanges={false}>
        <View style={styles.startDot} />
      </Marker>
      <Marker coordinate={line[line.length - 1]} anchor={{ x: 0.5, y: 0.5 }} tracksViewChanges={false}>
        <View style={styles.finishDot} />
      </Marker>
    </MapView>
  </View>;
}

// ---- Drawing a route ----------------------------------------------------------------------

/** A waypoint marker: START (Ink, Volt outline), FINISH (solid Volt), or a Chalk dot between.
 * Each sits in a larger clear grip so a finger can pick it up. */
export function RoutePin({ role }: { role: PointRole }) {
  if (role === 'between') return <View style={styles.grip}><View style={styles.betweenDot} /></View>;
  return <View style={styles.pinGrip}>
    <View style={[styles.pin, role === 'start' ? styles.pinStart : styles.pinFinish]}>
      <Text style={[styles.pinText, { color: role === 'start' ? colors.accent : colors.accentText }]}>{role === 'start' ? 'START' : 'FINISH'}</Text>
    </View>
  </View>;
}

/** About the website builder's zoom 15. */
const DRAW_DELTA = 0.012;

type DrawProps = {
  /** Where the map opens. Read once: the map never follows it afterwards. */
  center: LatLng;
  /** A first location fix that arrived after the map opened. Used once, then ignored. */
  recenter?: LatLng | null;
  points: Waypoint[];
  /** The road-following line, when the server has returned one. */
  path: LatLng[];
  showsUser: boolean;
  onAddPoint: (at: LatLng) => void;
  onMovePoint: (index: number, at: LatLng) => void;
};

/** The map a route is drawn on. Tap to add a point; press and hold a point, then drag, to
 * move it. Nothing here moves or zooms the map when points change: there is no `region`
 * prop and no fitting, only `initialRegion` and the single late re-centre. */
export function RouteDrawMap({ center, recenter, points, path, showsUser, onAddPoint, onMovePoint }: DrawProps) {
  const map = useRef<MapView>(null);
  const recentred = useRef(false);
  const opened = useRef(center).current;
  const pathLine = useMemo(() => path.map(toCoord), [path]);
  const pointLine = useMemo(() => points.map(toCoord), [points]);

  useEffect(() => {
    if (!recenter || recentred.current) return;
    recentred.current = true;
    map.current?.animateToRegion({ ...toCoord(recenter), latitudeDelta: DRAW_DELTA, longitudeDelta: DRAW_DELTA }, 0);
  }, [recenter]);

  if (!MAP_AVAILABLE) {
    return <View style={[styles.map, styles.empty, styles.notice]}>
      <Text style={styles.noticeText}>The map is not available in this Android build yet, so a route cannot be drawn here.</Text>
    </View>;
  }
  return <MapView
    ref={map}
    style={styles.map}
    userInterfaceStyle="dark"
    customMapStyle={DARK_MAP_STYLE}
    showsUserLocation={showsUser}
    showsMyLocationButton={false}
    tintColor={colors.accent}
    showsCompass={false}
    toolbarEnabled={false}
    pitchEnabled={false}
    moveOnMarkerPress={false}
    onPress={(event) => {
      const { coordinate, action } = event.nativeEvent;
      if (action === 'marker-press' || !coordinate) return;
      onAddPoint({ lat: coordinate.latitude, lng: coordinate.longitude });
    }}
    initialRegion={{ ...toCoord(opened), latitudeDelta: DRAW_DELTA, longitudeDelta: DRAW_DELTA }}>
    {pathLine.length >= 2
      ? <Polyline coordinates={pathLine} strokeColor={colors.accent} strokeWidth={5} lineJoin="round" lineCap="round" />
      : pointLine.length >= 2
        ? <Polyline coordinates={pointLine} strokeColor={colors.subtle} strokeWidth={3} lineDashPattern={[1, 7]} lineJoin="round" lineCap="round" />
        : null}
    {points.map((point, index) => {
      const role = pointRole(index, points.length);
      // The role is in the key: a point that stops being the finish is drawn afresh as a dot.
      return <Marker key={`${index}-${role}`} coordinate={toCoord(point)} anchor={{ x: 0.5, y: 0.5 }}
        draggable stopPropagation tracksViewChanges={false} zIndex={role === 'between' ? 1 : 2}
        accessibilityLabel={role === 'start' ? 'Start point' : role === 'finish' ? 'Finish point' : `Point ${index + 1}`}
        onDragEnd={(event) => {
          const at = event.nativeEvent.coordinate;
          if (at) onMovePoint(index, { lat: at.latitude, lng: at.longitude });
        }}>
        <RoutePin role={role} />
      </Marker>;
    })}
  </MapView>;
}

const styles = StyleSheet.create({
  preview: { height: 144, borderRadius: 14, overflow: 'hidden' },
  grip: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  betweenDot: { width: 16, height: 16, borderRadius: 8, backgroundColor: brand.chalk, borderWidth: 3, borderColor: brand.ink },
  pinGrip: { width: 62, height: 40, justifyContent: 'center' },
  pin: { height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', borderWidth: 2 },
  pinStart: { backgroundColor: brand.ink, borderColor: brand.volt },
  pinFinish: { backgroundColor: brand.volt, borderColor: brand.volt },
  pinText: { fontFamily: fonts.bodyStrong, fontSize: 9, lineHeight: 12, letterSpacing: 0.9 },
  map: { flex: 1, minHeight: 180, borderRadius: 14, overflow: 'hidden' },
  summary: { height: 240, marginBottom: 14, borderRadius: 14, overflow: 'hidden' },
  fill: { flex: 1 },
  pressed: { opacity: 0.8 },
  expand: { position: 'absolute', right: 10, bottom: 10, backgroundColor: brand.ink, borderRadius: 999, borderWidth: 1, borderColor: brand.line, paddingHorizontal: 12, paddingVertical: 6 },
  expandText: { fontFamily: fonts.bodyMedium, fontSize: 12, lineHeight: 16, color: brand.chalk },
  full: { flex: 1, backgroundColor: colors.background },
  close: { position: 'absolute', minHeight: 44, minWidth: 88, alignItems: 'center', justifyContent: 'center', backgroundColor: brand.volt, borderRadius: 999, paddingHorizontal: 20 },
  closeText: { fontFamily: fonts.bodyStrong, fontSize: 15, lineHeight: 20, color: brand.ink },
  mileDot: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 5, alignItems: 'center', justifyContent: 'center', backgroundColor: brand.ink, borderWidth: 1.5, borderColor: brand.chalk },
  mileText: { fontFamily: fonts.bodyStrong, fontSize: 11, lineHeight: 14, color: brand.chalk },
  empty: { backgroundColor: colors.panel, borderColor: colors.panelBorder, borderWidth: 1 },
  startDot: { width: 14, height: 14, borderRadius: 7, backgroundColor: colors.background, borderWidth: 2.5, borderColor: colors.accent },
  finishDot: { width: 14, height: 14, borderRadius: 7, backgroundColor: colors.accent },
  notice: { alignItems: 'center', justifyContent: 'center', padding: 20 },
  noticeText: { color: colors.muted, fontSize: 14, lineHeight: 21, textAlign: 'center' },
});
