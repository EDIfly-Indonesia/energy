const db = require('../services/database.service');
const { query, run } = db;
const trans = require('../controllers/controller-transaction');

async function runJob() {
  try {
    console.log('Running refund trouble charging job...');
    const sql = `SELECT t.no_trans, t.id_user, t.tgl_trans, t.chargebox_id, t.status_bayar, t.tipe_charging, t.ttl_refund, t.jml_kwh_order, t.jml_kwh_terpakai, t.grand_total, td.stop_reason
                FROM t_transaction_detail td
                LEFT JOIN t_transaction t ON t.no_trans::text = td.no_trans
                WHERE stop_reason = 'PowerLoss' AND t.ttl_refund = 0 AND t.jml_kwh_order > t.jml_kwh_terpakai
                ORDER BY t.id DESC`;

    const results = await query(sql);

    for (const row of results) {
      console.log(`Processing transaction: ${row.no_trans}`);

      // Sesi PowerLoss tidak pernah mengirim StopTransaction, jadi debit
      // "saat stop" tidak pernah berjalan. Sebelum perubahan 2026-11-17,
      // refund() di sini mengembalikan sisa tagihan yang sudah didebit di
      // muka. Sekarang tidak ada yang didebit di muka, sehingga memanggil
      // refund() hanya akan dilewati guard dan energi tersalurkan jadi gratis.
      //
      // Yang benar: tagih pemakaiannya, sama seperti jalur stop normal.
      const sudahDidebit = await query(
        `SELECT 1 FROM t_histori_saldo
          WHERE no_trans = $1::bigint AND jenis IN ('transaksi','debit_beli')
          LIMIT 1`,
        [row.no_trans]
      );

      if (sudahDidebit.length > 0) {
        // Data lama: sudah didebit penuh -> kembalikan sisanya.
        await trans.refund(row.no_trans, true);
        continue;
      }

      const grandTotal = Number(row.grand_total || 0);
      const orderVal = Number(row.jml_kwh_order || 0);
      const pakaiVal = Number(row.jml_kwh_terpakai || 0);
      const rasio = orderVal > 0
        ? Math.min(1, Math.max(0, pakaiVal / orderVal))
        : 1;
      const biaya = Math.round(grandTotal * rasio);

      if (biaya > 0) {
        const saldoService = require('../services/saldo.service');
        const hasil = await saldoService.debitSesiSelesai({
          idUser: row.id_user,
          noTrans: row.no_trans,
          jumlah: biaya,
          keterangan: `Pemakaian charging ${row.no_trans} (PowerLoss)`,
        });
        console.log(`[refundTrouble] debit pemakaian no_trans=${row.no_trans} Rp${biaya} ->`, JSON.stringify(hasil));
      } else {
        console.log(`[refundTrouble] no_trans=${row.no_trans} tanpa pemakaian, tidak ada debit`);
      }

      // Tandai sudah ditangani agar job tidak memproses ulang tiap menit.
      await run(
        `UPDATE t_transaction SET ttl_refund = $1 WHERE no_trans = $2`,
        [Math.max(1, grandTotal - biaya), row.no_trans]
      );
    }
  } catch (err) {
    console.error(err);
  }
}

module.exports = { run: runJob };
