import { describe, it, expect } from "vitest";
import { planRaise } from "./raise.js";
import { planReduction } from "./reduce.js";
import {
  DIFF_GEN_RAISE,
  DIFF_GEN_REDUCE,
  DIFF_GRID_RAISE,
  planDigest,
  raiseCase,
  reduceCase,
} from "./heat-differential-cases.js";

// Differential against the BASE planner (commit 6cc9aa2), 2026-11-30.
//
// The generator heat prices may change what a generator HEAT room costs and
// nothing else: every cool generator decision and every grid decision must be
// byte-identical to base. Each case below is a seeded random house
// (`heat-differential-cases.ts`): three rooms on, off or shed at random levels,
// envelope levels, needs, pins, ramps, debits, pacing history, cooldowns,
// bars, flicker, credits and a random cost book that also holds `heat:` rows.
// Generator cases carry only non-heat modes (none, 0, 1, 2, 3); grid cases
// carry heat (4) as well, because grid is never generator heat.
//
// How the frozen digests were made: the base planner modules (raise, costs,
// config, dead-window, needs, reduce, sensing, pacing, types) were copied with
// `git show 6cc9aa2:server/src/leveling/<f>.ts` into a scratch directory
// OUTSIDE this worktree, and a script there imported these same case builders
// next to those copies, ran base `planRaise` / `planReduction` on every case
// and printed `planDigest` of each plan (sha256 of its JSON, first 16 hex).
// Those digests are frozen here, so this test needs no base copy to run, and
// any change to a cool or grid decision, its journal text or its numbers
// breaks the matching case.
//
// Base plan mix, so the comparison is known to reach admission and not only
// refusals: generator raise cases 59 with a set_level, 47 with a power_on, 209 with no command; grid raise cases 35 with a set_level, 29 with a power_on, 43 with no command; generator
// reduction cases 66 shedding, 101 cutting levels, 15 trimming fans, 140 satisfied.

const BASE_GEN_RAISE: readonly string[] = [
  "1ec2f2dae75f1298", "6deee77b824e0b92", "743a8fdbfdb9d307", "cfec54ceae77bab2", "3ea2f2a7e646ee04", "69c957904278ed4d",
  "f4427f4e11574c76", "334bba89ba5c59e8", "6bc319369750476a", "355f94d136a2c1a5", "d1e7359997a6268f", "ad6dbe345fc5c191",
  "f30e7f5c3dc36ea2", "d1e7359997a6268f", "4020617f418c9fca", "dd9b6cff62985edb", "fe2d17e3eda3f664", "67a76d2d645867cb",
  "4734c002cab15643", "4fab5742f470a409", "ab4e9f5687b603ef", "da41efa16ac14b85", "164833aeae6c8bb6", "dc0776b4f6020e20",
  "d1e7359997a6268f", "ad6dbe345fc5c191", "f28b41ec18fc8525", "6cf8955d8cecdfb4", "8ab40752e1dd7eab", "d1e7359997a6268f",
  "95bb1761d8b96655", "58bdc35e21be81bd", "6aac78c6f0877bfa", "4aef1e61831bfca8", "d8c8220b6f24bab6", "0e71230529c71284",
  "aab94ddcce73836a", "d1a2620d696ed499", "d1e7359997a6268f", "31d1730996591ee1", "ffcb43eccb19b325", "7bef3e89275225f1",
  "c7a0ce0a22a6246d", "f44bf3badc299df0", "c01d2a27ca1c628c", "e2cecb7aefdf27e7", "6a4e28a23157aa33", "2da6a95f7098cd5a",
  "d36baeb157ab8b7c", "282d960ea734fe0f", "d1e7359997a6268f", "e1fd9c4a83bfb39a", "f2c4446575713181", "353014619893441a",
  "512e5d44e30a0c5d", "27084a5a88197bf7", "59fc164920992ce2", "df477ff31a747986", "1ec2f2dae75f1298", "dc125d6d02d8cc39",
  "c54b03093516cc2b", "5c1f1375d7c0c7ec", "c78794ec93ef138f", "51590f51fe1b78a7", "854e7726d29c9971", "d1e7359997a6268f",
  "b20b70554de274b1", "6cf8955d8cecdfb4", "d61c65514307b9da", "0a34c5cd1ac5f5e8", "fcb4f50631604043", "11c5885531b51487",
  "9935656ae672ef2b", "a0fbd0cbcca1570f", "8d4d7bc312e52ad6", "3fb6b36c72cf203c", "99d8383e41517a81", "38742b66dba0a80e",
  "6159f4c6d05665fa", "2fbac7cff688249d", "06c8e9570a000917", "2ce568f1d03fc12a", "5db365e701f7a37c", "c896a48dede976a4",
  "678d905d0510381a", "d1e7359997a6268f", "b4a2f28c75e6b511", "7b0bca6604bdd7e0", "b20b70554de274b1", "9b0a3a045b054a86",
  "96c6fa3922a199ee", "077407be4dcb0722", "d6c46930a671df68", "d1e7359997a6268f", "f691d6968354d3da", "3ea2f2a7e646ee04",
  "d1e7359997a6268f", "9447778edac45934", "e8ad8f4a432c36cd", "8d247912ed13e37e", "d1e7359997a6268f", "d1e7359997a6268f",
  "ec2565b2eff4fc02", "1506cf4113934c2e", "d1e7359997a6268f", "44e3ef02df6b900a", "6deee77b824e0b92", "3ea2f2a7e646ee04",
  "4ed2f343d5235317", "f28b41ec18fc8525", "b91a70c4c331ec2f", "d1e7359997a6268f", "2da990ac79a2da13", "d1e7359997a6268f",
  "d1e7359997a6268f", "c72c26cb565ae475", "1e4a689bc497fe5a", "b2ea9452964391a3", "d1e7359997a6268f", "00d4a9f348a56fda",
  "74d0f1686cf0fac7", "d2c1c6ff87934d2d", "325a0780077fe0cd", "b8341ab4d77fd433", "dcb37b270d9a3066", "14a5fe89dd8207ce",
  "34bd01af45e0ebf0", "eec87537f7fec103", "5d0df395c49e4b36", "51f97d8c9c2ba432", "854e7726d29c9971", "67d58c7347139ccf",
  "e5758f43145aa9ce", "8a314e0723472cae", "bae735a48c65c057", "d1e7359997a6268f", "b20b70554de274b1", "abe194323e52471f",
  "9a21f02989b2a876", "cd2b4ed2a2447d68", "d1e7359997a6268f", "b04f4e82ea3e22a1", "16f184749265813e", "5fe77b81a19399b1",
  "0fb1015253f60e76", "82c9033dc868153a", "d616c83b128e15d2", "ff670ceb8a8e4201", "a93179d346b757de", "c78794ec93ef138f",
  "049dc682e03ad05a", "7418ea4a638b1c78", "d9ae705416da87bb", "b3c9dc00761a5037", "d1e7359997a6268f", "e39de3277ff2f236",
  "08678ccc34b6e742", "406fb2523adc4595", "d1e7359997a6268f", "9922c94927f22677", "b8341ab4d77fd433", "077fb3d954f6afb7",
  "b53e9733d50f22cd", "d1e7359997a6268f", "0fb1015253f60e76", "d1e7359997a6268f", "fe267f30d1273e24", "662fe4e6375b1c8d",
  "6b5f7019a074557a", "969276dcfaa57791", "961c5e56f2aec1a6", "3aada5eb43faadf4", "61e4968242050762", "72ae8dbeef7f9954",
  "5d15177010421e0d", "f408ebf2dd641d5a", "678927eb45cb0640", "6cf236b549c4f644", "c6b49fa1145681f7", "d1e7359997a6268f",
  "350922a35ffe4480", "b6e0986894d5a063", "d1e7359997a6268f", "ff26e86ca5424c9e", "86c05640903f98e6", "bb774a0be3a25453",
  "3ea2f2a7e646ee04", "960c5dc6c4a71f71", "8d247912ed13e37e", "7930bb4a9bd32438", "3ea2f2a7e646ee04", "1db706c37cf112e0",
  "de57c30e3f783a68", "d1e7359997a6268f", "8933a0452a2ca5ea", "d1e7359997a6268f", "9ed7315280519b1f", "d1e7359997a6268f",
  "0efe7353109f9ef3", "82e48a431108dd49", "c686ebfa41c81d23", "412ad83bb2718f00", "2f4bfc353ed522ae", "d1e7359997a6268f",
  "046073d224e5f95c", "d1e7359997a6268f", "a841851172a7530d", "d838b1a0d40853e4", "8de91ccf08ea649e", "89dd129a86b78e33",
  "d1e7359997a6268f", "85ab46447cea9307", "8fe227c2eaf068b0", "6a88b4f67fb97337", "5fc2a6489d218529", "c78794ec93ef138f",
  "a465490776714113", "e753452290334c9f", "2a81272a304bf9a6", "622a8a3a3a8ada8c", "655f713b982c0509", "44910c8d90932373",
  "505b5cbae918f9d9", "858aed3225071e1d", "6ff49ffbbd9968d2", "0673e87ffdb257db", "ffd3815a8fb23aaf", "27e28123a51b0c4a",
  "023d9363644f86c8", "bd6820daac2ca528", "75634215d974bd14", "572f3e08f31b5126", "d249193577817f60", "1ec2f2dae75f1298",
  "96104c0648222fab", "d1e7359997a6268f", "d1e7359997a6268f", "c6e9cc5c6b2b2209", "1ec2f2dae75f1298", "d1e7359997a6268f",
  "6ea2eb6014fe2f6f", "78ffa99502a71e77", "b9a1eea0b8bd5ae8", "2a1377b0dede44bc", "97f679df649a5a46", "854e7726d29c9971",
  "9223488a9e8cd9f5", "c6e9cc5c6b2b2209", "efe61190bf90f146", "9680846075bc03f2", "df177d7df0f228d8", "d1e7359997a6268f",
  "337155909c3d250a", "3ef7a220c1abc983", "de920872528f21c9", "d1e7359997a6268f", "4bef4963bce40f96", "0fb1015253f60e76",
  "938a2228ea6f9f30", "b4c3475601121129", "d1e7359997a6268f", "9db0c9956112a776", "4cf3d8dba8ed8553", "db7b9b41316a5d12",
  "0652f5b665f47b63", "d1e7359997a6268f", "a24bc65377a1c4d6", "6768256b812cf044", "2a81272a304bf9a6", "575bda3c579f5886",
  "01f4d4d290381c38", "fea88c0fa267463f", "d1e7359997a6268f", "01ecca1a7eeb026b", "3ea2f2a7e646ee04", "db5991eaf40e0738",
  "66d802e243b34067", "f4427f4e11574c76", "d1e7359997a6268f", "d1e7359997a6268f", "6ce9459d95e0167c", "f4427f4e11574c76",
  "a01b011e8a3fde3e", "3ac04a47a7b8d6cb", "84be6bc94f42d292", "ae3b11a4c5430d8f", "9ab79d83149b8ef9", "9b0a3a045b054a86",
  "83f7dcbc5fa0f1ed", "6e3a7765f11a89b0", "c54b03093516cc2b", "ac78aa1e2d5e539e", "d1e7359997a6268f", "6aac78c6f0877bfa",
  "8d247912ed13e37e", "1bd04f8435e37eae", "d1e7359997a6268f", "d249193577817f60", "6cf8955d8cecdfb4", "e929fee527daef0b",
];

const BASE_GRID_RAISE: readonly string[] = [
  "a6fa23e7630d874b", "35332a0490439c48", "6aac78c6f0877bfa", "c78794ec93ef138f", "65aeccdde5ae2b70", "d1e7359997a6268f",
  "d1e7359997a6268f", "bb13ae117a950923", "5646f83fb2ecf00e", "c78794ec93ef138f", "39cad7b428baef1c", "ea5ae13f2c4af64c",
  "bbe689880adc5fc8", "93e998eb8d7cd3d9", "d1e7359997a6268f", "895c3b38c862c87a", "694f29068675cd70", "dfdff50ecc2b7164",
  "cb586b1566b41284", "ad1b7546afde5aa7", "53617baf1efbe723", "3bc75874c4221db2", "c54b03093516cc2b", "50b23af589a2cf88",
  "d1e7359997a6268f", "aca8e6e62d61f800", "c612949fd96dc767", "c9bce6b3301cfbc1", "d1e7359997a6268f", "5a297efb9c349e23",
  "bbe689880adc5fc8", "d1e7359997a6268f", "d1e7359997a6268f", "0c0063b409465deb", "d1e7359997a6268f", "d1e7359997a6268f",
  "e321df622abbd167", "6b2f3d99b35875cb", "aa9013c3afdbcf2d", "db5991eaf40e0738", "d1e7359997a6268f", "10b3d289081bbeac",
  "d1e7359997a6268f", "b00dfc5d2ad11693", "71b0b5f769ce53d0", "a14b03eb619f96e2", "fa3ce49db8067680", "256dcdd55c222553",
  "f55bc54f3c21487f", "8fd66cb4b5e89b5f", "dd66981362f1e2e2", "d1e7359997a6268f", "d39918292c0fb4af", "6b656b58186abe5d",
  "9fa6f830c405a33f", "b00dfc5d2ad11693", "b60af4c6a7927ca4", "af19df0511785a8d", "08678ccc34b6e742", "2e05451d44e75cbf",
  "d1e7359997a6268f", "f24256315631aa2d", "e870343772476949", "004630e4b123793c", "95452a32358c1e04", "f18ba7212ef409cb",
  "49e90671b8c70c82", "a3943107a302a41d", "6b6b918c3ba09e5c", "b28ca57a4e2b6cf4", "89f7f4923e84a341", "de148216113a1a4c",
  "98ec40970a1c1829", "0f009d6e3b63b10b", "87c2703a5bcaeaf1", "0fb1015253f60e76", "0d414202c895229d", "6aac78c6f0877bfa",
  "665e9e0241cace30", "5221035013ebef11", "b1cafbc71d68b1e8", "2c0a2d0625c30eaf", "42cb9eda84cfb6ce", "38bde5e3d8a0a2b5",
  "a17d34d901a47671", "cecc9d4fb9cbfdba", "4739f62db0f73d27", "2b6d1a1490f91c7a", "d1e7359997a6268f", "d1e7359997a6268f",
  "6416a5b405ac06f8", "2e4ec052a63288dc", "fb35477a5e81d756", "10ee81cdc3c685fd", "81ff76d0ef25b9aa", "4083a715abca79ca",
  "db5991eaf40e0738", "86fe6060abc298bb", "4f4b2529698477af", "73f55e05045a7602",
];

const BASE_GEN_REDUCE: readonly string[] = [
  "6bf02b7d7268fc87", "a4bf3fa415b1d078", "6ca262bd495d2508", "054f98f05189d1b8", "9417bc48058b1510", "a68749412ae1e705",
  "404e5889ce234c5d", "7b07e2078ef03fb0", "865dc394c5a70bc3", "dd8b10325b356d0d", "4c921f839f307db0", "265bfb56a1979a26",
  "d3298955c049894f", "cb34dba4bc369c08", "558a44b10eb59992", "6ff3bf786ad769ef", "75fb6243f5c518fe", "1e357623c59787e0",
  "49cb9cc0769d30ef", "6d1e231557c581ed", "dbc79af8d898e78c", "a33257f4a670c834", "b3711bc938732a78", "5170c5e71eddc9bc",
  "92c5ebc984e82765", "92c48c25f0cd0c39", "9cc98a20a3d691c0", "85398fbaa6eaa8c1", "0f0e06148eeeafe8", "930e9b5dd1ea3af0",
  "bdf0c6e019de3428", "2b30e81c232a9299", "31a60132fbcb8e20", "d54fd370801f49dd", "8e9a0f05c6be4564", "5ca157b31a015808",
  "69ab84e9a96738f7", "ac34f9a072eb0789", "1c8f66c38e6fcc9c", "4795bf77b056966b", "b3801923b3e5a61d", "1b6e87d371cbd93c",
  "7a6511d9e72610b9", "f329ae22f89b11c3", "ef2dc61d47b338cc", "0359b1e3d20cccb6", "b76c94a91163d98b", "ed64cb0b7dbee850",
  "dfc42828ad27aa1b", "5b08932ff6f75060", "27808d6e2de2b801", "0c2212e856bfdae2", "a8ff9ec95c117ba2", "2b8439c5e645cf48",
  "6c3c7b9c65e49eb3", "0d9d08683a6c5890", "a21dc97cf5e1724e", "46ec32856598d966", "a952dd069b7d0d6c", "b2d0af2e6af2aeb0",
  "814b2394e6c93262", "88f85942d96b0636", "d50038a7b0181466", "d0350eaa6fac1b4e", "1f0816cf85413417", "8fa72a72f6fe47a1",
  "2021c366606d995e", "74bdd2a61dbd5459", "c4fcefd6020a5e96", "29872173283c1a55", "16c8edafefef7596", "0854c7a83a70fcde",
  "2a547e49c71a6e96", "370139cb27de7b80", "23eda1a36571f3e7", "e987ccad9722d6f8", "579f6c7958a81cdf", "ea84f922c7d4a63f",
  "8b6d10556b83b674", "32b0b0aa0e1e9255", "42111efea091c9ce", "d2e34afeafcd2c00", "3ec8256ee6716668", "478b6f8d43866b31",
  "2b741b50833d7d9d", "c9fa356ef3e28254", "1d4a783dab097906", "c19802226da910c1", "e31ee71a76b0bb2f", "cbff9973639d96c2",
  "17f193d975ea560f", "80032fce80e5af3b", "11c0d59d5110fde7", "a7d0f8838cb43e76", "362cf25ae3cd7f02", "7708665ad45facbd",
  "325edfd1572b1202", "8fda3643462377c0", "8b0121ef18724c4b", "ac3ba01222a9decb", "57fc7d202f408edd", "483c6847432ed23c",
  "2c13a63adf9972f6", "727d1e0ec5c73901", "376f39f92fa81cc0", "1e34d24a31bc9f93", "e396193ae83204c0", "23c23b9a22cd5aad",
  "8bb239dd9f6c1d42", "29974c2a498ad7fb", "4a0fc38c4820be2f", "376bf4092209eddb", "b0edaf8c6053f23f", "f36975df2af1992d",
  "a6e08cf1f8ea3b53", "32b0b0aa0e1e9255", "900ba4410142cd24", "7893faa6f067d546", "9500dd324f6274c7", "13705296269af367",
  "47867fa6f2173f98", "ba31b2310029a447", "b44886aea709a3ff", "66c732a8bb346cad", "48ce07100ce7109e", "a81365b37e26dd0b",
  "5fa0314b1fde8ad3", "1df3b2f15821be77", "c62596d8e40fb7a9", "de8387fc0749bcac", "c54686034f0d50e1", "0588d403b793448b",
  "c710127ef8a15f1f", "37abd21f6403bb5a", "1592e0b9ee25ce1a", "2cd4853a6569ba96", "87b1e2a25b55a3fb", "8eced2660088385d",
  "d0faaee32df78c55", "80a86f030a0409e2", "a27f398845416dab", "805b6d878f5dda89", "9ac59134e5b17443", "6982b24876c44cf6",
  "cc36a9980a876b87", "e8ae4d0709d3f468", "8091ff72faf8825e", "52b75ec2047749c0", "7cd92e791d44fca1", "e9500d1e6c874d3f",
];

const seeds = (f: { first: number; count: number }): number[] =>
  Array.from({ length: f.count }, (_, i) => f.first + i);

describe("generator heat prices leave cool generator and grid decisions byte-identical to base", () => {
  it(`planRaise: ${DIFF_GEN_RAISE.count} seeded cool-only generator cases`, () => {
    expect(BASE_GEN_RAISE.length).toBe(DIFF_GEN_RAISE.count);
    const drift = seeds(DIFF_GEN_RAISE).filter((s, i) => planDigest(planRaise(raiseCase(s, "gen"))) !== BASE_GEN_RAISE[i]);
    expect(drift).toEqual([]);
  });

  it(`planRaise: ${DIFF_GRID_RAISE.count} seeded grid cases, heat rooms included`, () => {
    expect(BASE_GRID_RAISE.length).toBe(DIFF_GRID_RAISE.count);
    const drift = seeds(DIFF_GRID_RAISE).filter((s, i) => planDigest(planRaise(raiseCase(s, "grid"))) !== BASE_GRID_RAISE[i]);
    expect(drift).toEqual([]);
  });

  it(`planReduction: ${DIFF_GEN_REDUCE.count} seeded cool-only generator cases (protective cuts)`, () => {
    expect(BASE_GEN_REDUCE.length).toBe(DIFF_GEN_REDUCE.count);
    const drift = seeds(DIFF_GEN_REDUCE).filter((s, i) => planDigest(planReduction(reduceCase(s))) !== BASE_GEN_REDUCE[i]);
    expect(drift).toEqual([]);
  });

  it("the cases really carry heat rows in the book and heat rooms on grid", () => {
    const gen = seeds(DIFF_GEN_RAISE).map((s) => raiseCase(s, "gen"));
    expect(gen.every((c) => c.acs.every((a) => a.acMode !== 4))).toBe(true);
    expect(gen.filter((c) => Object.keys(c.book).some((k) => k.includes("|heat:"))).length).toBeGreaterThan(250);
    const grid = seeds(DIFF_GRID_RAISE).map((s) => raiseCase(s, "grid"));
    expect(grid.filter((c) => c.acs.some((a) => a.acMode === 4 && a.on)).length).toBeGreaterThan(30);
  });
});
