/**
 * FROZEN legacy DOM scheduler outputs (RF-EDIT W12b).
 *
 * Generated ONCE from playback/scheduler.ts at its final commit (7f87ddf)
 * immediately before its deletion — the scheduler mirrored the derive.ts
 * render lowering, so these constants ARE the legacy render semantics the
 * compositor's timing.ts must keep matching. Regeneration is impossible by
 * design; recover the generator from git history if a legitimate semantic
 * change ever requires refreezing (and say so loudly in that commit).
 */
export const FROZEN_SCHEDULER = {
  "basePrimary": [
    {
      "time": 0.5,
      "clipId": "clip-a",
      "revisionId": "22222222-2222-4222-8222-222222222222",
      "sourceTime": 0.5
    },
    {
      "time": 3.9,
      "clipId": "clip-a",
      "revisionId": "22222222-2222-4222-8222-222222222222",
      "sourceTime": 3.9
    },
    {
      "time": 4,
      "clipId": "clip-b",
      "revisionId": "33333333-3333-4333-8333-333333333333",
      "sourceTime": 1
    },
    {
      "time": 6.5,
      "clipId": "clip-b",
      "revisionId": "33333333-3333-4333-8333-333333333333",
      "sourceTime": 3.5
    }
  ],
  "preloadAt2_5": {
    "revisionId": "33333333-3333-4333-8333-333333333333",
    "sourceTime": 1
  },
  "dissolveIncoming": [
    {
      "time": 4,
      "opacity": 1,
      "sourceTime": 3.999
    },
    {
      "time": 4.25,
      "opacity": 0.75,
      "sourceTime": 3.999
    },
    {
      "time": 4.5,
      "opacity": 0.5,
      "sourceTime": 3.999
    },
    {
      "time": 4.999,
      "opacity": 0.001000000000000334,
      "sourceTime": 3.999
    }
  ],
  "wipes": {
    "wipe-left": [
      {
        "time": 4,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 1,
          "height": 1
        }
      },
      {
        "time": 4.25,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 0.75,
          "height": 1
        }
      },
      {
        "time": 4.75,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 0.25,
          "height": 1
        }
      }
    ],
    "wipe-right": [
      {
        "time": 4,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 1,
          "height": 1
        }
      },
      {
        "time": 4.25,
        "keepRect": {
          "x": 0.25,
          "y": 0,
          "width": 0.75,
          "height": 1
        }
      },
      {
        "time": 4.75,
        "keepRect": {
          "x": 0.75,
          "y": 0,
          "width": 0.25,
          "height": 1
        }
      }
    ],
    "wipe-up": [
      {
        "time": 4,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 1,
          "height": 1
        }
      },
      {
        "time": 4.25,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 1,
          "height": 0.75
        }
      },
      {
        "time": 4.75,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 1,
          "height": 0.25
        }
      }
    ],
    "wipe-down": [
      {
        "time": 4,
        "keepRect": {
          "x": 0,
          "y": 0,
          "width": 1,
          "height": 1
        }
      },
      {
        "time": 4.25,
        "keepRect": {
          "x": 0,
          "y": 0.25,
          "width": 1,
          "height": 0.75
        }
      },
      {
        "time": 4.75,
        "keepRect": {
          "x": 0,
          "y": 0.75,
          "width": 1,
          "height": 0.25
        }
      }
    ]
  },
  "dips": {
    "dip-to-black": [
      {
        "time": 3.5,
        "color": "black",
        "opacity": 0
      },
      {
        "time": 3.75,
        "color": "black",
        "opacity": 0.5
      },
      {
        "time": 3.99,
        "color": "black",
        "opacity": 0.9800000000000004
      },
      {
        "time": 4,
        "color": "black",
        "opacity": 1
      },
      {
        "time": 4.25,
        "color": "black",
        "opacity": 0.5
      },
      {
        "time": 4.49,
        "color": "black",
        "opacity": 0.019999999999999574
      }
    ],
    "dip-to-white": [
      {
        "time": 3.5,
        "color": "white",
        "opacity": 0
      },
      {
        "time": 3.75,
        "color": "white",
        "opacity": 0.5
      },
      {
        "time": 3.99,
        "color": "white",
        "opacity": 0.9800000000000004
      },
      {
        "time": 4,
        "color": "white",
        "opacity": 1
      },
      {
        "time": 4.25,
        "color": "white",
        "opacity": 0.5
      },
      {
        "time": 4.49,
        "color": "white",
        "opacity": 0.019999999999999574
      }
    ]
  },
  "fades": [
    {
      "time": 0.25,
      "color": "black",
      "opacity": 0.75
    },
    {
      "time": 0.5,
      "color": "black",
      "opacity": 0.5
    },
    {
      "time": 3.2,
      "color": "black",
      "opacity": 0.20000000000000018
    },
    {
      "time": 3.9,
      "color": "black",
      "opacity": 0.8999999999999999
    }
  ],
  "audioVolumes": [
    {
      "time": 0,
      "volume": 0
    },
    {
      "time": 0.5,
      "volume": 0.4
    },
    {
      "time": 1,
      "volume": 0.8
    },
    {
      "time": 3,
      "volume": 0.8
    },
    {
      "time": 4.5,
      "volume": 0.6000000000000001
    },
    {
      "time": 5.9,
      "volume": 0.03999999999999986
    }
  ]
} as const
