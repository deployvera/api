export const reqBody = (requiredFields = []) => {
  return (req, res, next) => {
    if (!req.body) {
      return res.status(400).json({ status: "Request body is missing" });
    }
    if (Object.keys(req.body).length === 0) {
      return res.status(400).json({ status: "Request body is empty" });
    }
    for (const field of requiredFields) {
      const value = req.body[field];
      // `!value` yanlıştı: boolean `false` ya da sayısal `0` de "eksik"
      // sayılıyordu. /admin/plans/:id "active: false" gönderdiğinde
      // (bir paketi yayından kaldırmak) istek burada reddediliyordu.
      // Asıl soru alanın VAR olup olmadığı, değerin doğru olup olmadığı
      // değil — onu zaten uç noktanın kendisi denetliyor.
      if (value === undefined || value === null || value === "") {
        return res.status(400).json({ status: `Request body is missing required field: ${field}` });
      }
    }
    next();
  };
};