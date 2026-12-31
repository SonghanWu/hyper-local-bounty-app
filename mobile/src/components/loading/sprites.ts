/**
 * The drawings of the loading scene. `box` is where each sits around its own
 * origin: left, top, width, height.
 */
export const sprites = {
  sky: { source: require('../../../assets/loading/sky.png'), box: [0, -250, 560, 254] },
  trees: { source: require('../../../assets/loading/trees.png'), box: [27, -122, 551, 126] },
  dashes: { source: require('../../../assets/loading/dashes.png'), box: [-4, 30, 602, 13] },
  door: { source: require('../../../assets/loading/door.png'), box: [-82, -167, 164, 171] },
  sofaLegs: { source: require('../../../assets/loading/sofaLegs.png'), box: [-68, -13, 136, 17] },
  sofa: { source: require('../../../assets/loading/sofa.png'), box: [-88, -84, 176, 79] },
  shadow: { source: require('../../../assets/loading/shadow.png'), box: [-38, -9, 76, 18] },
  fingers: { source: require('../../../assets/loading/fingers.png'), box: [496, 290, 100, 62] },
  hands: { source: require('../../../assets/loading/hands.png'), box: [200, 118, 622, 787] },
  pawBack: { source: require('../../../assets/loading/pawBack.png'), box: [-4, -4, 13, 32] },
  pawFront: { source: require('../../../assets/loading/pawFront.png'), box: [-4, -4, 13, 32] },
  tail: { source: require('../../../assets/loading/tail.png'), box: [-19, -28, 23, 32] },
  dogBody: { source: require('../../../assets/loading/dogBody.png'), box: [-40, -58, 78, 39] },
  dogHead: { source: require('../../../assets/loading/dogHead.png'), box: [-18, -37, 63, 51] },
  dogCollar: { source: require('../../../assets/loading/dogCollar.png'), box: [-15, -1, 29, 13] },
  dogEar: { source: require('../../../assets/loading/dogEar.png'), box: [-18, -4, 27, 36] },
  shoe: { source: require('../../../assets/loading/shoe.png'), box: [-9, -11, 28, 19] },
  coin: { source: require('../../../assets/loading/coin.png'), box: [-150, -150, 300, 300] },
  dollar: { source: require('../../../assets/loading/dollar.png'), box: [-58, -94, 117, 180] },
  eyes: { source: require('../../../assets/loading/eyes.png'), box: [-106, -79, 212, 90] },
  pupils: { source: require('../../../assets/loading/pupils.png'), box: [-93, -60, 186, 52] },
  boxBig: { source: require('../../../assets/loading/boxBig.png'), box: [-26, -36, 52, 40] },
  boxSmall: { source: require('../../../assets/loading/boxSmall.png'), box: [-22, -31, 44, 35] },
  pin15: { source: require('../../../assets/loading/pin15.png'), box: [-33, -80, 66, 84] },
  pin40: { source: require('../../../assets/loading/pin40.png'), box: [-33, -80, 66, 84] },
  pin20: { source: require('../../../assets/loading/pin20.png'), box: [-33, -80, 66, 84] },
} as const;

export type SpriteName = keyof typeof sprites;
