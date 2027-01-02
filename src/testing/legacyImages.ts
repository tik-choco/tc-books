import { files } from "./opfs";

// Independently computed CIDv1 fixtures for [2] and ten identical 1 MiB chunks.
export const small = {
  cid: "bafyreidejnj7q7eddf4kk5lxvxad52rymi74szllx2vcrayp3wqi4b7dm4",
  chunk: "bafkreig3yg2msah74sgvow25uxddqbabex3f3mh6hysess3w5kmgiv6zqy",
  size: [1], count: 1, bytes: Uint8Array.of(2),
};
export const large = {
  cid: "bafyreiahqlrpwdlelayqnyka6riab7cibzghmjxhgrxdqb33tvsff2qdeq",
  chunk: "bafkreibq4fevl27rgurgnxbp7adh42aqiyd6ouflxhj3gzmcxcxzbh6lla",
  size: [26, 0, 160, 0, 0], count: 10, bytes: new Uint8Array(1048576),
};

export function seedImage(image: typeof small) {
  const encode = (s: string) => new TextEncoder().encode(s);
  const manifest = Uint8Array.from([
    0xa3, ...encode("dnameitc-shareddsize"), ...image.size, ...encode("fchunks"), 0x80 + image.count,
    ...encode(("x;" + image.chunk).repeat(image.count)),
  ]);
  files().set("mistlib-blocks/" + image.cid, manifest);
  files().set("mistlib-blocks/" + image.chunk, image.bytes.slice());
}
