'use strict';

/**
 * Sumber tunggal mutasi saldo pengguna (`t_saldo_user`).
 *
 * Keputusan produk 2026-11-03:
 *   - `t_saldo_user` adalah SATU-SATUNYA sumber kebenaran saldo.
 *   - DOKU hanya dipakai untuk top up; pembelian energi & refund sepenuhnya lokal.
 *   - `t_user_mobile.id_wallet` adalah identitas penampung saldo milik kita
 *     (format `WLT-xxxxxx`), bukan sub-account DOKU.
 *
 * ATURAN KERAS untuk semua fungsi di sini:
 *   1. Setiap mutasi WAJIB di dalam transaksi DB.
 *   2. Baris saldo dikunci dengan `SELECT ... FOR UPDATE` sebelum dibaca,
 *      supaya dua request bersamaan tidak lolos cek saldo yang sama.
 *   3. Setiap mutasi WAJIB menulis jejak ke `t_histori_saldo` dalam transaksi
 *      yang sama. Tidak boleh ada uang bergerak tanpa jejak.
 *   4. Operasi wajib idempoten berdasarkan (no_trans, jenis) — unique index
 *      `uq_histori_saldo_jenis_trans` menjadi pengaman terakhir di level DB.
 *
 * PENTING — saldo TIDAK di-update langsung dari sini.
 *
 * `t_histori_saldo` sudah punya trigger `thistorisaldo_ai`:
 *
 *   CREATE TRIGGER thistorisaldo_ai AFTER INSERT ON t_histori_saldo
 *   EXECUTE FUNCTION trg_thistorisaldo_ai();
 *   -- fungsi: UPDATE t_saldo_user SET saldo = saldo + NEW.jumlah WHERE id_user = NEW.id_user;
 *
 * Artinya `jumlah` harus BERTANDA: kredit positif, debit NEGATIF. Trigger yang
 * menulis `t_saldo_user`. Menulis saldo langsung di sini akan bertabrakan dengan
 * trigger dan nilainya kembali ke semula (pernah terjadi: UPDATE 70.000 lalu
 * trigger menambah +30.000 sehingga kembali 100.000).
 */

const db = require('./database.service');
const { query, run, pool } = db;

/** Jenis mutasi yang dikenal. */
const JENIS = Object.freeze({
  DEBIT_BELI: 'debit_beli',
  KREDIT_TOPUP: 'kredit_topup',
  KREDIT_REFUND: 'kredit_refund',
  KREDIT_REFUND_QRIS: 'kredit_refund_qris',
  KOREKSI: 'koreksi',
  HOLD_BELI: 'hold_beli',
  RELEASE_HOLD: 'release_hold',
});

/** Saldo terkini. Mengembalikan 0 bila baris saldo belum ada. */
async function getSaldo(idUser, client = null) {
  const q = client ? (s, p) => client.query(s, p).then((r) => r.rows) : query;
  const rows = await q(
    'SELECT saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1',
    [idUser]
  );
  return rows.length ? Number(rows[0].saldo) : 0;
}

/** Saldo dan saldo on-hold terkini. Mengembalikan { saldo, saldo_on_hold }. */
async function getSaldoDetail(idUser, client = null) {
  const q = client ? (s, p) => client.query(s, p).then((r) => r.rows) : query;
  const rows = await q(
    'SELECT saldo, COALESCE(saldo_on_hold, 0) as saldo_on_hold FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1',
    [idUser]
  );
  return rows.length 
    ? { saldo: Number(rows[0].saldo), saldo_on_hold: Number(rows[0].saldo_on_hold) }
    : { saldo: 0, saldo_on_hold: 0 };
}

/**
 * Pastikan baris saldo ada. Trigger tusermobile_ai membuatnya saat registrasi,
 * tetapi data lama bisa saja belum punya.
 */
async function pastikanBarisSaldo(client, idUser) {
  await client.query(
    `INSERT INTO t_saldo_user (id_user, saldo, updated_at)
     SELECT $1, 0, now()
      WHERE NOT EXISTS (SELECT 1 FROM t_saldo_user WHERE id_user = $1)`,
    [idUser]
  );
}

/** Sudah pernah tercatat mutasi (no_trans, jenis)? Dipakai untuk idempotensi. */
async function sudahTercatat(client, noTrans, jenis) {
  const { rows } = await client.query(
    'SELECT 1 FROM t_histori_saldo WHERE no_trans = $1::bigint AND jenis = $2 LIMIT 1',
    [noTrans, jenis]
  );
  return rows.length > 0;
}

/**
 * Terapkan satu mutasi saldo di dalam transaksi yang sudah berjalan.
 * Mengembalikan { ok, saldo_awal, saldo_akhir, duplikat }.
 *
 * @param {object} client
 * @param {{idUser:number, noTrans:string|number|null, jenis:string, jumlah:number, keterangan?:string, hanyaJikaCukup?:boolean}} o
 */
async function terapkan(client, o) {
  const { idUser, noTrans, jenis, jumlah, keterangan } = o;
  const nilai = Number(jumlah);

  if (!Number.isFinite(nilai) || nilai <= 0) {
    throw new Error(`jumlah mutasi tidak valid: ${jumlah}`);
  }

  await pastikanBarisSaldo(client, idUser);

  // Idempotensi: mutasi dengan (no_trans, jenis) sama tidak diulang.
  if (noTrans != null && (await sudahTercatat(client, noTrans, jenis))) {
    const saldo = await getSaldo(idUser, client);
    return { ok: true, saldo_awal: saldo, saldo_akhir: saldo, duplikat: true };
  }

  // Kunci baris SEBELUM membaca angka. Tanpa ini, dua pembayaran bersamaan
  // membaca saldo yang sama dan keduanya lolos.
  const { rows } = await client.query(
    'SELECT id, saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE',
    [idUser]
  );
  const saldoAwal = Number(rows[0].saldo);

  const kredit = jenis !== JENIS.DEBIT_BELI;
  const jumlahBertanda = kredit ? nilai : -nilai;
  const saldoAkhir = saldoAwal + jumlahBertanda;

  if (!kredit && saldoAwal < nilai) {
    return { ok: false, alasan: 'SALDO_KURANG', saldo_awal: saldoAwal, saldo_akhir: saldoAwal };
  }
  if (saldoAkhir < 0) {
    return { ok: false, alasan: 'SALDO_MINUS', saldo_awal: saldoAwal, saldo_akhir: saldoAwal };
  }

  // TIDAK menulis t_saldo_user di sini — trigger thistorisaldo_ai yang
  // melakukannya saat baris histori di-INSERT (saldo = saldo + NEW.jumlah).
  await client.query(
    `INSERT INTO t_histori_saldo
       (id_user, tgl, jumlah, keterangan, jenis, no_trans, saldo_awal, saldo_akhir)
     VALUES ($1, now(), $2, $3, $4, $5::bigint, $6, $7)`,
    [idUser, jumlahBertanda, keterangan || jenis, jenis, noTrans ?? null, saldoAwal, saldoAkhir]
  );

  // Baca ulang agar nilai kembalian akurat (setelah trigger berjalan).
  const { rows: after } = await client.query(
    'SELECT saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1',
    [idUser]
  );
  const saldoTercatat = Number(after[0].saldo);

  return { ok: true, saldo_awal: saldoAwal, saldo_akhir: saldoTercatat, duplikat: false };
}

/**
 * Debit saldo untuk pembelian energi, sekaligus menandai transaksi lunas.
 *
 * PENTING: pendebitan TIDAK dilakukan di sini. Sudah ada trigger DB
 * `trg_ttransaction_au` yang mendebit saldo otomatis ketika status berubah
 * `order` -> `ready` dengan `id_carabayar = 2`:
 *
 *   INSERT INTO t_histori_saldo (..., jumlah, ..., jenis)
 *   VALUES (..., -1 * NEW.grand_total, ..., 'transaksi');
 *
 * Menulis debit sendiri di sini akan membuat saldo terdebit DUA KALI
 * (pernah terjadi: satu pembayaran 15.000 mengurangi saldo 30.000).
 *
 * Yang dilakukan di sini hanya: kunci transaksi, kunci saldo, pastikan saldo
 * cukup, lalu picu trigger lewat UPDATE status.
 */
async function debitPembelian({ idUser, noTrans, jumlah }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Kunci transaksi lebih dulu agar status tidak berubah di tengah jalan.
    const { rows } = await client.query(
      `SELECT id, status_transaksi, status_bayar, grand_total
         FROM t_transaction WHERE no_trans = $1::bigint AND id_user = $2 FOR UPDATE`,
      [noTrans, idUser]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'TRANSAKSI_TIDAK_DITEMUKAN' };
    }
    if (rows[0].status_transaksi !== 'order' || rows[0].status_bayar !== 'unpaid') {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'SUDAH_DIBAYAR', status: rows[0].status_transaksi };
    }

    // Tagihan dari server, bukan angka kiriman klien.
    const tagihan = Number(rows[0].grand_total);
    if (jumlah != null && Number(jumlah) !== tagihan) {
      console.warn(`[saldo] jumlah klien ${jumlah} != grand_total ${tagihan}; memakai grand_total`);
    }

    await pastikanBarisSaldo(client, idUser);

    // Kunci baris saldo SEBELUM dibaca: dua pembayaran bersamaan tidak boleh
    // sama-sama lolos cek saldo.
    const s = await client.query(
      'SELECT id, saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE',
      [idUser]
    );
    const saldoAwal = Number(s.rows[0].saldo);

    if (saldoAwal < tagihan) {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'SALDO_KURANG', saldo_awal: saldoAwal, tagihan };
    }

    // Status 'paid' = sudah dibayar, BELUM didebit.
    //
    // Keputusan produk 2026-11-17: saldo baru dipotong saat sesi charging
    // selesai, dengan nominal sesuai energi yang benar-benar tersalurkan
    // (lihat debitSesiSelesai). Sebelumnya debit terjadi di sini sebesar
    // grand_total penuh, sehingga pengguna yang berhenti di tengah sesi harus
    // menunggu refund — dan refund itu tidak pernah jalan.
    //
    // Cek saldo di atas tetap dilakukan sebagai prasyarat UX: pengguna tidak
    // boleh masuk sesi charging bila saldo tidak cukup untuk tagihan penuh.
    await client.query(
      `UPDATE t_transaction
          SET status_transaksi = 'paid', status_bayar = 'paid',
              id_carabayar = 2, tgl_bayar = now(), update_at = now()
        WHERE no_trans = $1::bigint AND id_user = $2 AND status_transaksi = 'order'`,
      [noTrans, idUser]
    );

    // Reservasi ikut menjadi 'ready' bila ada.
    await client.query(
      `UPDATE t_reservasi SET status = 'ready' WHERE transaction_id = $1::bigint`,
      [noTrans]
    );

    const after = await client.query(
      'SELECT saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1',
      [idUser]
    );
    const saldoAkhir = Number(after.rows[0].saldo);

    await client.query('COMMIT');
    // saldoAkhir == saldoAwal: belum ada uang yang bergerak.
    return {
      ok: true,
      saldo_awal: saldoAwal,
      saldo_akhir: saldoAkhir,
      tagihan,
      ditunda: true,
      duplikat: false,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Kredit saldo (top up atau refund). Idempoten per (no_trans, jenis). */
async function kredit({ idUser, noTrans, jenis, jumlah, keterangan }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const hasil = await terapkan(client, { idUser, noTrans, jenis, jumlah, keterangan });
    if (!hasil.ok) {
      await client.query('ROLLBACK');
      return hasil;
    }
    await client.query('COMMIT');
    return hasil;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}


/**
 * Debit saldo setelah sesi charging SELESAI.
 *
 * `jumlah` = biaya energi yang benar-benar terpakai, dihitung pemanggil dari
 * (terpakai / order) * grand_total. Idempoten per (no_trans, 'debit_beli'):
 * pemanggilan ganda (mis. StopTransaction dikirim dua kali oleh mesin) tidak
 * mendebit dua kali.
 *
 * Bila saldo ternyata tidak cukup (pengguna memakai saldonya di tempat lain
 * selama sesi berjalan), mutasi TETAP dicatat dan saldo boleh minus. Energi
 * sudah tersalurkan, jadi menolak debit berarti memberi energi gratis; saldo
 * minus tercatat di ledger dan terlihat oleh admin.
 */
async function debitSesiSelesai({ idUser, noTrans, jumlah, keterangan }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await pastikanBarisSaldo(client, idUser);

    const nilai = Math.round(Number(jumlah));
    if (!Number.isFinite(nilai) || nilai <= 0) {
      await client.query('ROLLBACK');
      return { ok: true, jumlah: 0, dilewati: true };
    }

    if (await sudahTercatat(client, noTrans, JENIS.DEBIT_BELI)) {
      const saldo = await getSaldo(idUser, client);
      await client.query('COMMIT');
      return { ok: true, saldo_awal: saldo, saldo_akhir: saldo, duplikat: true };
    }

    const { rows } = await client.query(
      'SELECT id, saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE',
      [idUser]
    );
    const saldoAwal = Number(rows[0].saldo);
    const saldoAkhir = saldoAwal - nilai;

    await client.query(
      `INSERT INTO t_histori_saldo
         (id_user, tgl, jumlah, keterangan, jenis, no_trans, saldo_awal, saldo_akhir)
       VALUES ($1, now(), $2, $3, $4, $5::bigint, $6, $7)`,
      [
        idUser,
        -nilai,
        keterangan || `Pembayaran sesi ${noTrans}`,
        JENIS.DEBIT_BELI,
        noTrans,
        saldoAwal,
        saldoAkhir,
      ]
    );

    await client.query(
      `UPDATE t_transaction
          SET status_bayar = 'paid',
              tgl_bayar = COALESCE(tgl_bayar, now()),
              update_at = now()
        WHERE no_trans = $1::bigint`,
      [noTrans]
    );

    await client.query('COMMIT');
    return { ok: true, saldo_awal: saldoAwal, saldo_akhir: saldoAkhir, jumlah: nilai };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * HOLD saldo saat pembelian energi (alur escrow, keputusan produk 2026-12-01).
 *
 * Saldo TERSEDIA berkurang sebesar grand_total (ditahan / on hold), tapi
 * belum menjadi biaya. Penyelesaian terjadi di releaseHold saat sesi
 * charging berakhir: debit sebesar pemakaian + kembalikan sisa hold.
 *
 * Implementasi:
 *   - baris ledger `hold_beli` jumlah -grand_total → saldo tersedia turun
 *     via trigger thistorisaldo_ai;
 *   - kolom t_saldo_user.saldo_on_hold dinaikkan sebesar grand_total;
 *   - status transaksi 'paid' (sudah dibayar, belum settle).
 *
 * Idempoten per (no_trans, 'hold_beli').
 */
async function holdPembelian({ idUser, noTrans, jumlah }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT id, status_transaksi, status_bayar, grand_total
         FROM t_transaction WHERE no_trans = $1::bigint AND id_user = $2 FOR UPDATE`,
      [noTrans, idUser]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'TRANSAKSI_TIDAK_DITEMUKAN' };
    }
    if (rows[0].status_transaksi !== 'order' || rows[0].status_bayar !== 'unpaid') {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'SUDAH_DIBAYAR', status: rows[0].status_transaksi };
    }

    // Tagihan dari server, bukan angka kiriman klien.
    const tagihan = Math.round(Number(rows[0].grand_total));
    if (jumlah != null && Math.round(Number(jumlah)) !== tagihan) {
      console.warn(`[saldo] jumlah klien ${jumlah} != grand_total ${tagihan}; memakai grand_total`);
    }
    if (tagihan <= 0) {
      // Transaksi gratis: tidak ada yang perlu ditahan.
      await client.query(
        `UPDATE t_transaction
            SET status_transaksi = 'paid', status_bayar = 'paid',
                id_carabayar = 2, tgl_bayar = now(), update_at = now()
          WHERE no_trans = $1::bigint AND id_user = $2 AND status_transaksi = 'order'`,
        [noTrans, idUser]
      );
      await client.query(
        `UPDATE t_reservasi SET status = 'ready' WHERE transaction_id = $1::bigint`,
        [noTrans]
      );
      await client.query('COMMIT');
      return { ok: true, tagihan: 0, ditahan: 0, gratis: true };
    }

    await pastikanBarisSaldo(client, idUser);

    // Idempoten: hold ganda untuk no_trans sama tidak diulang.
    if (await sudahTercatat(client, noTrans, JENIS.HOLD_BELI)) {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'SUDAH_DIBAYAR' };
    }

    // Kunci baris saldo SEBELUM dibaca: dua pembayaran bersamaan tidak boleh
    // sama-sama lolos cek saldo.
    const s = await client.query(
      'SELECT id, saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE',
      [idUser]
    );
    const saldoAwal = Number(s.rows[0].saldo);

    if (saldoAwal < tagihan) {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'SALDO_KURANG', saldo_awal: saldoAwal, tagihan };
    }

    // Saldo tersedia turun via trigger (jumlah negatif).
    await client.query(
      `INSERT INTO t_histori_saldo
         (id_user, tgl, jumlah, keterangan, jenis, no_trans, saldo_awal, saldo_akhir)
       VALUES ($1, now(), $2, $3, $4, $5::bigint, $6, $7)`,
      [
        idUser,
        -tagihan,
        `Hold pembelian ${noTrans}`,
        JENIS.HOLD_BELI,
        noTrans,
        saldoAwal,
        saldoAwal - tagihan,
      ]
    );

    // Uang berpindah ke "ditahan".
    await client.query(
      `UPDATE t_saldo_user SET saldo_on_hold = COALESCE(saldo_on_hold,0) + $1, updated_at = now()
         WHERE id_user = $2`,
      [tagihan, idUser]
    );

    // Status 'paid' = sudah dibayar + ditahan, BELUM settle.
    await client.query(
      `UPDATE t_transaction
          SET status_transaksi = 'paid', status_bayar = 'paid',
              id_carabayar = 2, tgl_bayar = now(), update_at = now()
        WHERE no_trans = $1::bigint AND id_user = $2 AND status_transaksi = 'order'`,
      [noTrans, idUser]
    );
    await client.query(
      `UPDATE t_reservasi SET status = 'ready' WHERE transaction_id = $1::bigint`,
      [noTrans]
    );

    await client.query('COMMIT');
    return {
      ok: true,
      saldo_awal: saldoAwal,
      saldo_tersedia: saldoAwal - tagihan,
      tagihan,
      ditahan: tagihan,
      duplikat: false,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Penyelesaian hold saat sesi charging berakhir (alur escrow).
 *
 * `dipakai` = biaya energi yang benar-benar tersalurkan (dihitung pemanggil
 * dari rasio pemakaian × grand_total). Dalam SATU transaksi DB:
 *   - debit `debit_beli` sebesar `dipakai` (biaya final);
 *   - kredit `release_hold` sebesar `hold - dipakai` (sisa dikembalikan);
 *   - `saldo_on_hold` dikurangi sebesar hold penuh.
 * Net efek: saldo terpotong persis biaya pemakaian, sisa hold kembali
 * tersedia. Idempoten per (no_trans, 'debit_beli') — StopTransaction
 * ganda aman.
 *
 * Transaksi LEGACY (didebit di muka, tanpa hold) tidak melewati sini —
 * pemanggil tetap memakai jalur refund lama.
 */
async function releaseHold({ idUser, noTrans, dipakai }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await pastikanBarisSaldo(client, idUser);

    // Nilai hold dari ledger (nominal positif dari baris hold_beli).
    const holdRows = await client.query(
      `SELECT jumlah FROM t_histori_saldo
        WHERE no_trans = $1::bigint AND jenis = $2 LIMIT 1`,
      [noTrans, JENIS.HOLD_BELI]
    );
    if (holdRows.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, alasan: 'TIDAK_ADA_HOLD' };
    }
    const hold = Math.abs(Number(holdRows.rows[0].jumlah));

    // Idempoten: settle ganda untuk no_trans sama tidak diulang. Untuk sesi
    // tanpa pemakaian (biaya 0) tidak ada baris debit_beli, jadi baris
    // release_hold juga diperiksa agar hold tidak dilepas dua kali.
    if (
      (await sudahTercatat(client, noTrans, JENIS.DEBIT_BELI)) ||
      (await sudahTercatat(client, noTrans, JENIS.RELEASE_HOLD))
    ) {
      const saldo = await getSaldo(idUser, client);
      await client.query('COMMIT');
      return { ok: true, saldo_akhir: saldo, duplikat: true };
    }

    const biaya = Math.min(hold, Math.max(0, Math.round(Number(dipakai) || 0)));
    const sisa = hold - biaya;

    const s = await client.query(
      'SELECT id, saldo FROM t_saldo_user WHERE id_user = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE',
      [idUser]
    );
    const saldoAwal = Number(s.rows[0].saldo);

    // Debit biaya (bisa nol bila tidak ada pemakaian).
    if (biaya > 0) {
      await client.query(
        `INSERT INTO t_histori_saldo
           (id_user, tgl, jumlah, keterangan, jenis, no_trans, saldo_awal, saldo_akhir)
         VALUES ($1, now(), $2, $3, $4, $5::bigint, $6, $7)`,
        [
          idUser,
          -biaya,
          `Pemakaian charging ${noTrans}`,
          JENIS.DEBIT_BELI,
          noTrans,
          saldoAwal,
          saldoAwal - biaya,
        ]
      );
    }

    // Kembalikan sisa hold ke saldo tersedia.
    if (sisa > 0) {
      await client.query(
        `INSERT INTO t_histori_saldo
           (id_user, tgl, jumlah, keterangan, jenis, no_trans, saldo_awal, saldo_akhir)
         VALUES ($1, now(), $2, $3, $4, $5::bigint, $6, $7)`,
        [
          idUser,
          sisa,
          `Pelepasan hold sisa ${noTrans}`,
          JENIS.RELEASE_HOLD,
          noTrans,
          saldoAwal - biaya,
          saldoAwal - biaya + sisa,
        ]
      );
    }

    // Hold habis: kembalikan kolom penanda ke nol.
    await client.query(
      `UPDATE t_saldo_user
          SET saldo_on_hold = GREATEST(0, COALESCE(saldo_on_hold,0) - $1),
              updated_at = now()
        WHERE id_user = $2`,
      [hold, idUser]
    );

    await client.query(
      `UPDATE t_transaction
          SET status_bayar = 'paid',
              tgl_bayar = COALESCE(tgl_bayar, now()),
              update_at = now()
        WHERE no_trans = $1::bigint`,
      [noTrans]
    );

    await client.query('COMMIT');
    return {
      ok: true,
      saldo_awal: saldoAwal,
      saldo_akhir: saldoAwal - biaya + sisa,
      hold,
      biaya,
      sisa_dikembalikan: sisa,
      duplikat: false,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = {
  JENIS,
  getSaldo,
  terapkan,
  debitPembelian,
  holdPembelian,
  releaseHold,
  debitSesiSelesai,
  kredit,
};
